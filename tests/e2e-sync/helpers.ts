import { expect, type APIRequestContext } from '@playwright/test';
import type { State } from '../../lib/domain/model';
import type { Command } from '../../lib/domain/engine';

export const origin = 'http://127.0.0.1:5181';
export const statePath = '/demo/api/sync/state';
export const commandPath = '/demo/api/sync/commands';
export type Snapshot = { roomId: string; principalId: string; revision: number; epoch: string; state: State };
export type ResponseBody = Snapshot & { result: unknown; commandId: string; replayed: boolean };

export async function login(api: APIRequestContext, username = 'guest') {
  const response = await api.post('/demo/auth/login', {
    form: { username, password: 'mira-sync-e2e-password-only', next: '/demo' },
    maxRedirects: 0,
  });
  expect(response.status()).toBe(303);
  expect(response.headers().location).toBe('/demo');
}

export async function snapshot(api: APIRequestContext): Promise<Snapshot> {
  const response = await api.get(statePath);
  expect(response.status(), await response.text()).toBe(200);
  expect(response.headers()['cache-control']).toContain('no-store');
  return response.json();
}

export function envelope(state: Snapshot, command: Command, commandId = crypto.randomUUID()) {
  if ((command.type === 'setCart' || command.type === 'submitOrder') && !Object.hasOwn(command, 'expectedItems')) {
    command = { ...command, expectedItems: state.state.carts[command.guestId] ?? [] };
  }
  return { commandId, expectedRevision: state.revision, epoch: state.epoch, command };
}

export const requestHeaders = (state: Snapshot) => ({
  Origin: origin,
  'X-Mira-Sync-Scope': `${state.roomId}:${state.principalId}`,
});

export async function command(api: APIRequestContext, action: Command): Promise<ResponseBody> {
  const state = await snapshot(api);
  const response = await api.post(commandPath, {
    data: envelope(state, action), headers: requestHeaders(state),
  });
  expect(response.status(), await response.text()).toBe(200);
  return response.json();
}

export async function join(api: APIRequestContext) {
  const result = await command(api, { type: 'enterTableByToken', token: 'mira-table-12', confirm: true, registered: false });
  return (result.result as { guestId: string }).guestId;
}

export const cartItem = { productId: 'p1', quantity: 1, modifierIds: [], comment: '' };
