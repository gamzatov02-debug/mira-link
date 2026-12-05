import {assertInvariants, execute} from '../domain/engine';
import {seed} from '../domain/seed';
import type {SyncCommandResponse, SyncIdentitySnapshot, SyncSnapshot} from './protocol';
import type {Receipt, SyncRepository} from './repository';
import {SyncError} from './errors';
import {canonicalCommand, parseSyncCommand} from './validation';

export type SyncPrincipal = {roomId: string; principalId: string};
const MAX_SNAPSHOT_BYTES = 1_000_000;
const encoder = new TextEncoder();

async function digest(text: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export class SyncService {
  constructor(private readonly repository: SyncRepository) {}

  private validate(snapshot: SyncSnapshot) {
    if (!Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0 || !snapshot.epoch || !snapshot.state.config.demoMode) {
      throw new Error('Unsupported or non-demo stored state');
    }
    assertInvariants(snapshot.state);
    return snapshot;
  }

  async read(principal: SyncPrincipal): Promise<SyncIdentitySnapshot> {
    const snapshot = await this.repository.load(principal.roomId) ?? await this.repository.initialize({
      roomId: principal.roomId, revision: 0, epoch: crypto.randomUUID(), state: seed(),
    });
    return {...this.validate(snapshot), principalId: principal.principalId};
  }

  private replay(receipt: Receipt, requestHash: string, snapshot: SyncIdentitySnapshot): SyncCommandResponse {
    if (receipt.requestHash !== requestHash) {
      throw new SyncError(409, 'IDEMPOTENCY_CONFLICT', 'Этот идентификатор уже использован для другого действия.', snapshot);
    }
    // Never resurrect a guest/order ID from a completed, reset demonstration.
    if (receipt.epoch !== snapshot.epoch) {
      throw new SyncError(409, 'EPOCH_CONFLICT', 'Демонстрация была сброшена. Проверьте стол и повторите действие.', snapshot);
    }
    return {...snapshot, commandId: receipt.commandId, result: receipt.result, replayed: true};
  }

  async command(principal: SyncPrincipal, value: unknown): Promise<SyncCommandResponse> {
    const request = parseSyncCommand(value);
    const requestHash = await digest(canonicalCommand(request.command, request.epoch));
    // Receipt lookup comes first: the previous HTTP response might have been lost
    // after commit, even though its expectedRevision is now stale.
    const receipt = await this.repository.findReceipt(principal.roomId, principal.principalId, request.commandId);
    const previous = await this.read(principal);
    if (receipt) return this.replay(receipt, requestHash, previous);
    if (request.epoch !== previous.epoch || request.expectedRevision !== previous.revision) {
      // The first lookup may have raced a successful commit just BEFORE read().
      // A stale precondition must not hide that command's now-durable result.
      const lateReceipt = await this.repository.findReceipt(principal.roomId, principal.principalId, request.commandId);
      if (lateReceipt) return this.replay(lateReceipt, requestHash, await this.read(principal));
    }
    if (request.epoch !== previous.epoch) {
      throw new SyncError(409, 'EPOCH_CONFLICT', 'Демонстрация была сброшена. Проверьте стол и повторите действие.', previous);
    }
    if (request.expectedRevision !== previous.revision) {
      throw new SyncError(409, 'REVISION_CONFLICT', 'Данные уже изменились на другом устройстве. Проверьте обновлённый экран и повторите действие.', previous);
    }

    const command = {...request.command};
    // The durable transport ID is authoritative in shared mode. Client-provided
    // order keys or employee-context IDs must not collide across devices/users.
    if ('key' in command) command.key = `${principal.principalId}:${request.commandId}`;
    if (command.type === 'authenticateEmployee') command.contextId = `sync:${principal.principalId}:${request.commandId}`;
    let executed: ReturnType<typeof execute>;
    try { executed = execute(previous.state, command); }
    catch (error) {
      throw new SyncError(422, 'DOMAIN_REJECTED', error instanceof Error ? error.message : 'Действие недоступно.');
    }
    this.validate({...previous, state: executed.state});
    if (encoder.encode(JSON.stringify(executed.state)).byteLength > MAX_SNAPSHOT_BYTES) {
      throw new SyncError(413, 'ROOM_CAPACITY', 'Достигнут лимит тестовой комнаты. Сохраните результаты и создайте новую комнату.');
    }
    const next: SyncSnapshot = {
      roomId: previous.roomId, revision: previous.revision + 1,
      epoch: command.type === 'reset' ? crypto.randomUUID() : previous.epoch,
      state: executed.state,
    };
    const committedReceipt: Receipt = {
      roomId: principal.roomId, principalId: principal.principalId,
      commandId: request.commandId, requestHash, result: executed.result ?? null,
      revision: next.revision, epoch: next.epoch,
    };
    if (await this.repository.commit(previous, next, committedReceipt)) {
      return {...next, principalId: principal.principalId, commandId: request.commandId, result: committedReceipt.result, replayed: false};
    }

    // Another process may have committed this same command while we executed it.
    const concurrentReceipt = await this.repository.findReceipt(principal.roomId, principal.principalId, request.commandId);
    const current = await this.read(principal);
    if (concurrentReceipt) return this.replay(concurrentReceipt, requestHash, current);
    throw new SyncError(409, current.epoch === request.epoch ? 'REVISION_CONFLICT' : 'EPOCH_CONFLICT',
      'Данные изменились во время отправки. Проверьте обновлённый экран и повторите действие.', current);
  }
}
