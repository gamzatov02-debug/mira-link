import {assertInvariants, type Command, type execute} from '../domain/engine';
import type {
  SyncCommandRequest,
  SyncCommandResponse,
  SyncErrorBody,
  SyncIdentitySnapshot,
  SyncStatus,
} from './protocol';

export const SYNC_PENDING_KEY = 'mira-link-sync-pending-v1';
const SCOPE_KEY = 'mira-link-sync-scope-v1';
const STATE_URL = '/demo/api/sync/state';
const COMMAND_URL = '/demo/api/sync/commands';

type PendingCommand = {
  version: 1;
  scope: string;
  request: SyncCommandRequest;
};

export type SyncClientOptions = {
  fetch: typeof fetch;
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  onSnapshot: (snapshot: SyncIdentitySnapshot) => void;
  onStatus?: (status: SyncStatus) => void;
  onReset?: () => void;
  onConfirmedCommand?: (command: Command, result: unknown) => void;
  onRecoveredCommand?: (command: Command, result: unknown) => void;
  pollIntervalMs?: number;
  retryLimit?: number;
  retryBaseMs?: number;
  requestTimeoutMs?: number;
  random?: () => number;
};

export class SyncClientError extends Error {
  constructor(message: string, readonly code: string, readonly ambiguous = false) {
    super(message);
    this.name = 'SyncClientError';
  }
}

const scopeOf = (snapshot: SyncIdentitySnapshot) => `${snapshot.roomId}:${snapshot.principalId}`;

function identitySnapshot(value: unknown): SyncIdentitySnapshot {
  const candidate = value as Partial<SyncIdentitySnapshot> | null;
  if (!candidate || typeof candidate.roomId !== 'string' || !candidate.roomId ||
    typeof candidate.principalId !== 'string' || !candidate.principalId ||
    !Number.isSafeInteger(candidate.revision) || candidate.revision! < 0 ||
    typeof candidate.epoch !== 'string' || !candidate.epoch || !candidate.state) {
    throw new SyncClientError('Сервер вернул некорректное состояние.', 'INVALID_RESPONSE');
  }
  assertInvariants(candidate.state);
  if (candidate.state.config.demoMode !== true) {
    throw new SyncClientError('Этот режим поддерживает только демонстрационные операции.', 'DEMO_REQUIRED');
  }
  return candidate as SyncIdentitySnapshot;
}

function pendingCommand(value: unknown): PendingCommand {
  const candidate = value as Partial<PendingCommand> | null;
  const request = candidate?.request;
  if (candidate?.version !== 1 || typeof candidate.scope !== 'string' || !candidate.scope ||
    !request || typeof request.commandId !== 'string' || !request.commandId ||
    !Number.isSafeInteger(request.expectedRevision) || request.expectedRevision < 0 ||
    typeof request.epoch !== 'string' || !request.epoch ||
    !request.command || typeof request.command.type !== 'string') {
    throw new SyncClientError('Не удалось прочитать ожидающую отправку. Сохраните данные этой вкладки и обратитесь к администратору.', 'INVALID_PENDING');
  }
  return candidate as PendingCommand;
}

/**
 * One durable command per tab. A transport failure never becomes a local success.
 * Revision conflicts are returned to the user: replaying a stale setCart/payment
 * command against a newer state could overwrite another device's decision.
 */
export class SyncClient {
  private snapshot: SyncIdentitySnapshot | null = null;
  private status: SyncStatus = {
    mode: 'server', phase: 'connecting', ready: false, pending: false,
    message: 'Подключение к общему демо…', retryable: false,
  };
  private pending: PendingCommand | null = null;
  private pendingNeedsRecovery = false;
  private pendingAttempts = 0;
  private readFailures = 0;
  private started = false;
  private stopped = false;
  private storageBlocked = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private refreshPromise: Promise<void> | null = null;
  private sendPromise: Promise<unknown> | null = null;
  private controllers = new Set<AbortController>();

  constructor(private readonly options: SyncClientOptions) {}

  getStatus = () => this.status;
  getSnapshot = () => this.snapshot;

  private update(patch: Partial<SyncStatus>) {
    this.status = {
      ...this.status,
      ready: this.snapshot !== null && !this.storageBlocked,
      pending: this.pending !== null,
      roomId: this.snapshot?.roomId,
      revision: this.snapshot?.revision,
      ...patch,
    };
    this.options.onStatus?.(this.status);
  }

  async start() {
    if (this.started) return this.refreshPromise ?? Promise.resolve();
    this.started = true;
    this.stopped = false;
    try {
      const saved = this.options.storage.getItem(SYNC_PENDING_KEY);
      if (saved) {
        this.pending = pendingCommand(JSON.parse(saved));
        this.pendingNeedsRecovery = true;
      }
    } catch (error) {
      this.storageBlocked = true;
      this.update({phase: 'error', retryable: false, errorCode: 'INVALID_PENDING',
        message: error instanceof Error ? error.message : 'Хранилище этой вкладки недоступно.'});
      return;
    }
    await this.refresh();
    this.schedule();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    for (const controller of this.controllers) controller.abort();
  }

  private schedule() {
    if (this.stopped || this.storageBlocked) return;
    if (this.timer) clearTimeout(this.timer);
    const base = this.options.pollIntervalMs ?? 2000;
    const delay = Math.min(30000, base * 2 ** Math.min(this.readFailures, 4));
    const jitter = 0.9 + (this.options.random ?? Math.random)() * 0.2;
    this.timer = setTimeout(() => {
      void this.refresh().finally(() => this.schedule());
    }, delay * jitter);
  }

  private async request(url: string, init?: RequestInit): Promise<{response: Response; body: unknown}> {
    const controller = new AbortController();
    this.controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), this.options.requestTimeoutMs ?? 10000);
    try {
      const response = await this.options.fetch(url, {
        ...init,
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal: controller.signal,
      });
      const body: unknown = await response.json();
      return {response, body};
    } finally {
      clearTimeout(timer);
      this.controllers.delete(controller);
    }
  }

  private accept(next: SyncIdentitySnapshot) {
    const previous = this.snapshot;
    const sameScope = previous && scopeOf(previous) === scopeOf(next);
    if (sameScope && next.revision < previous.revision) return;
    if (sameScope && next.revision === previous.revision && next.epoch !== previous.epoch) {
      throw new SyncClientError('Версия общего демо изменилась некорректно. Обновите страницу.', 'INVALID_REVISION');
    }
    const savedScope = this.options.storage.getItem(SCOPE_KEY);
    const changed = (previous && (!sameScope || previous.epoch !== next.epoch)) ||
      savedScope !== `${scopeOf(next)}:${next.epoch}`;
    // No browser-local domain snapshot is read or written in server mode.
    this.options.storage.setItem(SCOPE_KEY, `${scopeOf(next)}:${next.epoch}`);
    this.snapshot = next;
    if (changed) this.options.onReset?.();
    this.options.onSnapshot(next);
  }

  private serverError(body: unknown, fallback: string): SyncClientError {
    const parsed = body as Partial<SyncErrorBody> | null;
    return new SyncClientError(
      typeof parsed?.error?.message === 'string' ? parsed.error.message : fallback,
      typeof parsed?.error?.code === 'string' ? parsed.error.code : 'SERVER_ERROR',
    );
  }

  refresh(): Promise<void> {
    if (this.refreshPromise) return this.refreshPromise;
    if (this.storageBlocked || this.stopped) return Promise.resolve();
    this.refreshPromise = this.readState().finally(() => { this.refreshPromise = null; });
    return this.refreshPromise;
  }

  private async readState() {
    try {
      const {response, body} = await this.request(STATE_URL);
      if (!response.ok) throw this.serverError(body, 'Общее демо временно недоступно.');
      if (this.stopped) return;
      const next = identitySnapshot(body);
      this.accept(next);
      this.readFailures = 0;
      if (this.pending) {
        if (this.pending.scope !== scopeOf(next)) {
          this.update({phase: 'error', retryable: true, errorCode: 'SCOPE_CHANGED',
            message: 'В этой вкладке ожидает проверки действие другого аккаунта или демо. Войдите в прежний аккаунт, чтобы проверить отправку.'});
          return;
        }
        if (!this.sendPromise && this.pendingAttempts < (this.options.retryLimit ?? 3)) {
          // Keep the original epoch even after a reset. The server first checks
          // its receipt (the pending command itself may have caused the reset),
          // and rejects any uncommitted command from an older epoch.
          await this.sendPending().catch(() => undefined);
        }
        return;
      }
      this.update({phase: 'synced', retryable: false, errorCode: undefined,
        message: 'Общее демо · изменения синхронизируются'});
    } catch (error) {
      if (this.stopped) return;
      // sendPending has already set a more precise status for command errors.
      if (error instanceof SyncClientError && ['REVISION_CONFLICT', 'EPOCH_CONFLICT', 'IDEMPOTENCY_CONFLICT', 'PENDING_COMMAND'].includes(error.code)) return;
      this.readFailures += 1;
      this.update({phase: 'offline', retryable: true,
        errorCode: error instanceof SyncClientError ? error.code : 'NETWORK_ERROR',
        message: error instanceof SyncClientError ? error.message :
          this.pending ? 'Связь прервана. Отправка ещё не подтверждена; новые действия приостановлены.' :
            'Нет связи с общим демо. Показаны последние подтверждённые данные.'});
    }
  }

  /** Manual retry / browser online event: never allocates a new command ID. */
  async retry() {
    if (this.storageBlocked || this.stopped) return;
    if (this.sendPromise) {
      await this.sendPromise.catch(() => undefined);
      return;
    }
    this.pendingAttempts = 0;
    await this.refresh();
  }

  async dispatch(command: Command): Promise<ReturnType<typeof execute>['result']> {
    if (this.storageBlocked) throw new SyncClientError('Для надёжной отправки необходимо хранилище этой вкладки.', 'STORAGE_UNAVAILABLE');
    if (!this.snapshot) throw new SyncClientError('Сначала дождитесь подключения к общему демо.', 'NOT_READY');
    if (this.pending) throw new SyncClientError('Предыдущее действие ещё не подтверждено. Сначала проверьте его отправку.', 'PENDING_COMMAND', true);
    if (this.stopped) throw new SyncClientError('Синхронизация остановлена. Обновите страницу.', 'STOPPED');
    const request: SyncCommandRequest = {
      commandId: crypto.randomUUID(),
      expectedRevision: this.snapshot.revision,
      epoch: this.snapshot.epoch,
      command: JSON.parse(JSON.stringify(command)) as Command,
    };
    const pending: PendingCommand = {version: 1, scope: scopeOf(this.snapshot), request};
    try {
      // Persist before the first byte leaves this tab, including on slow/offline links.
      this.options.storage.setItem(SYNC_PENDING_KEY, JSON.stringify(pending));
    } catch {
      throw new SyncClientError('Не удалось сохранить ожидающую отправку. Действие не отправлено.', 'STORAGE_UNAVAILABLE');
    }
    this.pending = pending;
    this.pendingNeedsRecovery = false;
    this.pendingAttempts = 0;
    return this.sendPending();
  }

  private clearPending() {
    // A failed removal must keep the queue blocked; otherwise a reload could
    // replay the old operation after a new command has already been accepted.
    try {
      this.options.storage.removeItem(SYNC_PENDING_KEY);
    } catch {
      this.storageBlocked = true;
      this.update({phase: 'error', ready: false, retryable: false, errorCode: 'STORAGE_UNAVAILABLE',
        message: 'Действие проверено, но хранилище вкладки недоступно. Новые действия приостановлены.'});
      throw new SyncClientError('Действие проверено, но хранилище вкладки недоступно. Новые действия приостановлены.', 'STORAGE_UNAVAILABLE');
    }
    this.pending = null;
    this.pendingAttempts = 0;
  }

  private sendPending(): Promise<unknown> {
    if (this.sendPromise) return this.sendPromise;
    this.sendPromise = this.attemptPending().finally(() => { this.sendPromise = null; });
    return this.sendPromise;
  }

  private async attemptPending(): Promise<unknown> {
    const pending = this.pending;
    if (!pending) return undefined;
    const retryLimit = this.options.retryLimit ?? 3;
    let lastError: SyncClientError | undefined;
    for (; this.pendingAttempts < retryLimit;) {
      if (this.stopped) throw new SyncClientError('Отправка будет проверена после открытия демо.', 'PENDING_COMMAND', true);
      this.pendingAttempts += 1;
      this.update({phase: 'pending', retryable: false, errorCode: undefined,
        message: 'Проверяем подтверждение действия…'});
      try {
        const {response, body} = await this.request(COMMAND_URL, {
          method: 'POST',
          headers: {'Content-Type': 'application/json', 'X-Mira-Sync-Scope': pending.scope},
          body: JSON.stringify(pending.request),
        });
        if (this.stopped) throw new SyncClientError('Отправка будет проверена после открытия демо.', 'PENDING_COMMAND', true);
        if (!response.ok) {
          const error = this.serverError(body, 'Не удалось выполнить действие.');
          if (error.code === 'SCOPE_CONFLICT') {
            this.pendingAttempts = retryLimit;
            throw new SyncClientError('Аккаунт или комната изменились. Войдите в прежний аккаунт, чтобы проверить ожидающую отправку.', 'SCOPE_CHANGED', true);
          }
          const parsed = body as Partial<SyncErrorBody> | null;
          if (parsed?.snapshot && parsed.principalId) {
            const latest = identitySnapshot({...parsed.snapshot, principalId: parsed.principalId});
            if (scopeOf(latest) === pending.scope && (!this.snapshot || scopeOf(this.snapshot) === pending.scope)) this.accept(latest);
          }
          if ([400, 409, 413, 422].includes(response.status)) {
            this.clearPending();
            this.update({phase: 'error', retryable: false, errorCode: error.code,
              message: error.code === 'REVISION_CONFLICT'
                ? 'Данные изменились на другом устройстве. Проверьте обновлённый экран и повторите действие.'
                : error.message});
            throw error;
          }
          if (response.status === 401 || response.status === 403 || response.status === 404) {
            this.pendingAttempts = retryLimit;
            throw new SyncClientError(`${error.message} Ожидающее действие сохранено для проверки.`, error.code, true);
          }
          throw new SyncClientError('Ответ сервера не подтверждён. Отправка будет проверена с тем же номером.', 'PENDING_COMMAND', true);
        }
        const next = identitySnapshot(body);
        const result = body as SyncCommandResponse;
        if (scopeOf(next) !== pending.scope || result.commandId !== pending.request.commandId || typeof result.replayed !== 'boolean') {
          throw new SyncClientError('Не удалось проверить подтверждение действия. Новые действия приостановлены.', 'INVALID_RESPONSE', true);
        }
        if (this.snapshot && scopeOf(this.snapshot) !== pending.scope) {
          this.pendingAttempts = retryLimit;
          throw new SyncClientError('Аккаунт или комната изменились. Войдите в прежний аккаунт, чтобы проверить ожидающую отправку.', 'SCOPE_CHANGED', true);
        }
        if (this.snapshot && next.epoch !== this.snapshot.epoch && next.revision <= this.snapshot.revision) {
          this.clearPending();
          this.update({phase: 'error', retryable: false, errorCode: 'EPOCH_CONFLICT',
            message: 'Общее демо уже сброшено. Результат предыдущего демо не применяется.'});
          throw new SyncClientError(this.status.message, 'EPOCH_CONFLICT');
        }
        this.accept(next);
        const recovered = this.pendingNeedsRecovery;
        // Save returned browser identity before removing its durable request.
        // A crash between acknowledgement and a caller's React update must not
        // make that tab join the same table as another, unintended guest.
        this.options.onConfirmedCommand?.(pending.request.command, result.result);
        if (recovered) this.options.onRecoveredCommand?.(pending.request.command, result.result);
        this.clearPending();
        this.pendingNeedsRecovery = false;
        this.update({phase: 'synced', retryable: false, errorCode: undefined,
          message: recovered ? 'Отправка проверена. Действие выполнено один раз.' : 'Общее демо · изменения синхронизируются'});
        return result.result;
      } catch (error) {
        if (!this.pending || this.storageBlocked) throw error;
        if (this.stopped) throw error;
        lastError = error instanceof SyncClientError ? error : undefined;
        // A lost response may follow a committed transaction. Keep this exact
        // payload and ID across retries and reloads; do not generate a new action.
        this.update({phase: 'offline', retryable: true,
          errorCode: error instanceof SyncClientError ? error.code : 'NETWORK_ERROR',
          message: error instanceof SyncClientError ? error.message :
            'Связь прервана. Отправка ещё не подтверждена; новые действия приостановлены.'});
        if (this.pendingAttempts < retryLimit) {
          const wait = (this.options.retryBaseMs ?? 500) * 2 ** (this.pendingAttempts - 1);
          await new Promise(resolve => setTimeout(resolve, wait));
        }
      }
    }
    this.pendingNeedsRecovery = true;
    const identityError = lastError && ['UNAUTHORIZED', 'AUTH_REQUIRED', 'SCOPE_CHANGED', 'FORBIDDEN'].includes(lastError.code) ? lastError : undefined;
    this.update({phase: identityError ? 'error' : 'offline', retryable: true,
      errorCode: identityError?.code ?? 'PENDING_COMMAND',
      message: identityError?.message ?? 'Отправка ещё не подтверждена. Нажмите «Проверить отправку» после восстановления связи.'});
    throw new SyncClientError(this.status.message, 'PENDING_COMMAND', true);
  }
}
