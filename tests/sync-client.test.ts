import assert from 'node:assert/strict';
import test from 'node:test';
import { execute, type Command } from '../lib/domain/engine';
import { seed } from '../lib/domain/seed';
import { SyncClient, SYNC_PENDING_KEY, type SyncClientOptions } from '../lib/sync/client';
import type { SyncCommandRequest, SyncIdentitySnapshot } from '../lib/sync/protocol';

const epoch = '5368b970-152a-4a90-b203-40867c680604';
const initial = (): SyncIdentitySnapshot => ({ roomId: 'mira-test', principalId: 'guest', revision: 0, epoch, state: seed() });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const enter: Command = { type: 'enterTableByToken', token: 'mira-table-12', confirm: true, registered: false };

function storage() {
  const entries = new Map<string, string>();
  return {
    entries,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value); },
    removeItem: (key: string) => { entries.delete(key); },
  };
}

function client(fetcher: SyncClientOptions['fetch'], persisted = storage(), extras: Partial<SyncClientOptions> = {}) {
  return new SyncClient({
    fetch: fetcher, storage: persisted, onSnapshot: () => {},
    pollIntervalMs: 100_000, requestTimeoutMs: 1_000, retryBaseMs: 0, retryLimit: 2, random: () => 0.5,
    ...extras,
  });
}

test('server mode never invents local success before the initial authoritative snapshot', async () => {
  const persisted = storage();
  let requests = 0;
  const instance = client(async () => { requests++; throw new TypeError('offline'); }, persisted);
  try {
    await instance.start();
    assert.equal(instance.getStatus().ready, false);
    assert.equal(instance.getSnapshot(), null);
    await assert.rejects(instance.dispatch(enter), { code: 'NOT_READY' });
    assert.equal(requests, 1);
    assert.equal(persisted.getItem(SYNC_PENDING_KEY), null);
  } finally { instance.stop(); }
});

test('a lost response retries the exact durable command ID and reports success only on acknowledgement', async () => {
  const before = initial();
  const executed = execute(before.state, enter);
  const after = { ...before, revision: 1, state: executed.state };
  const persisted = storage();
  const requests: SyncCommandRequest[] = [];
  const instance = client(async (_url, init) => {
    assert.equal(init?.credentials, 'same-origin');
    assert.equal(init?.cache, 'no-store');
    assert.equal(init?.redirect, 'error');
    if (init?.method !== 'POST') return json(before);
    assert.equal(new Headers(init.headers).get('X-Mira-Sync-Scope'), 'mira-test:guest');
    const body = JSON.parse(String(init.body)) as SyncCommandRequest;
    requests.push(body);
    assert.deepEqual(JSON.parse(persisted.getItem(SYNC_PENDING_KEY)!).request, body);
    if (requests.length === 1) throw new TypeError('response lost after server commit');
    return json({ ...after, commandId: body.commandId, result: executed.result, replayed: true });
  }, persisted);
  try {
    await instance.start();
    const result = await instance.dispatch(enter);
    assert.deepEqual(result, executed.result);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0], requests[1]);
    assert.equal(instance.getStatus().phase, 'synced');
    assert.equal(instance.getSnapshot()?.revision, 1);
    assert.equal(persisted.getItem(SYNC_PENDING_KEY), null);
    assert.equal(persisted.getItem('mira-link-demo-v1'), null);
  } finally { instance.stop(); }
});

test('an ambiguous command blocks new writes and survives reload with its original result', async () => {
  const before = initial();
  const executed = execute(before.state, enter);
  const after = { ...before, revision: 1, state: executed.state };
  const persisted = storage();
  const sent: SyncCommandRequest[] = [];
  const first = client(async (_url, init) => {
    if (init?.method !== 'POST') return json(before);
    sent.push(JSON.parse(String(init.body)));
    throw new TypeError('connection dropped');
  }, persisted, { retryLimit: 1 });
  await first.start();
  await assert.rejects(first.dispatch(enter), { code: 'PENDING_COMMAND' });
  await assert.rejects(first.dispatch({ type: 'reset' }), { code: 'PENDING_COMMAND' });
  assert.equal(first.getStatus().pending, true);
  first.stop();

  const recovered: unknown[] = [];
  const second = client(async (_url, init) => {
    if (init?.method !== 'POST') return json(after);
    const body = JSON.parse(String(init.body));
    sent.push(body);
    return json({ ...after, commandId: body.commandId, result: executed.result, replayed: true });
  }, persisted, { onRecoveredCommand: (command, result) => recovered.push({ command, result }) });
  try {
    await second.start();
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[0], sent[1]);
    assert.deepEqual(recovered, [{ command: enter, result: executed.result }]);
    assert.equal(second.getStatus().pending, false);
    assert.equal(second.getSnapshot()?.state.guests.length, 1);
    assert.equal(persisted.getItem(SYNC_PENDING_KEY), null);
  } finally { second.stop(); }
});

test('first server bootstrap clears obsolete device context while preserving a recoverable pending command', async () => {
  const before = initial();
  const executed = execute(before.state, enter);
  const after = { ...before, revision: 1, state: executed.state };
  const persisted = storage();
  const request: SyncCommandRequest = { commandId: crypto.randomUUID(), expectedRevision: 0, epoch, command: enter };
  persisted.setItem(SYNC_PENDING_KEY, JSON.stringify({ version: 1, scope: 'mira-test:guest', request }));
  const events: string[] = [];
  const instance = client(async (_url, init) => {
    if (init?.method !== 'POST') return json(after);
    assert.deepEqual(JSON.parse(String(init.body)), request);
    return json({ ...after, commandId: request.commandId, result: executed.result, replayed: true });
  }, persisted, {
    onReset: () => {
      events.push('reset-device-context');
      assert.notEqual(persisted.getItem(SYNC_PENDING_KEY), null);
    },
    onRecoveredCommand: (_command, result) => {
      events.push('recover-guest');
      assert.deepEqual(result, executed.result);
    },
  });
  try {
    await instance.start();
    assert.deepEqual(events, ['reset-device-context', 'recover-guest']);
    assert.equal(persisted.getItem(SYNC_PENDING_KEY), null);
  } finally { instance.stop(); }
});

test('revision conflicts refresh the display but never automatically rebase a stale cart', async () => {
  const before = initial();
  const latest = { ...before, revision: 2 };
  const persisted = storage();
  let posts = 0;
  const instance = client(async (_url, init) => {
    if (init?.method !== 'POST') return json(before);
    posts++;
    return json({
      error: { code: 'REVISION_CONFLICT', message: 'Conflict' },
      snapshot: latest, principalId: latest.principalId,
    }, 409);
  }, persisted);
  try {
    await instance.start();
    await assert.rejects(instance.dispatch({ type: 'setCart', guestId: 'guest-1', items: [] }), { code: 'REVISION_CONFLICT' });
    assert.equal(posts, 1);
    assert.equal(instance.getSnapshot()?.revision, 2);
    assert.equal(instance.getStatus().pending, false);
    assert.equal(persisted.getItem(SYNC_PENDING_KEY), null);
  } finally { instance.stop(); }
});

test('a delayed polling response cannot overwrite a more recent acknowledged command', async () => {
  const before = initial();
  const latest = { ...before, revision: 2 };
  let reads = 0;
  let resolvePoll!: (response: Response) => void;
  const pendingPoll = new Promise<Response>(resolve => { resolvePoll = resolve; });
  const instance = client(async (_url, init) => {
    if (init?.method === 'POST') {
      const request = JSON.parse(String(init.body));
      return json({ ...latest, commandId: request.commandId, result: null, replayed: false });
    }
    if (++reads === 1) return json(before);
    return pendingPoll;
  });
  try {
    await instance.start();
    const polling = instance.refresh();
    await instance.dispatch({ type: 'setSimulator', delay: 0, posError: false });
    resolvePoll(json({ ...before, revision: 1 }));
    await polling;
    assert.equal(instance.getSnapshot()?.revision, 2);
  } finally { instance.stop(); }
});

test('a delayed successful response cannot restore guest identity after a newer reset was observed', async () => {
  const before = initial();
  const executed = execute(before.state, enter);
  const committed = { ...before, revision: 1, state: executed.state };
  const reset = { ...initial(), revision: 2, epoch: crypto.randomUUID() };
  let reads = 0;
  let resolvePost!: (response: Response) => void;
  let sent!: SyncCommandRequest;
  const delayed = new Promise<Response>(resolve => { resolvePost = resolve; });
  const persisted = storage();
  const instance = client(async (_url, init) => {
    if (init?.method !== 'POST') return json(++reads === 1 ? before : reset);
    sent = JSON.parse(String(init.body));
    return delayed;
  }, persisted);
  try {
    await instance.start();
    const result = instance.dispatch(enter);
    const rejected = assert.rejects(result, { code: 'EPOCH_CONFLICT' });
    await instance.refresh();
    resolvePost(json({ ...committed, commandId: sent.commandId, result: executed.result, replayed: false }));
    await rejected;
    assert.equal(instance.getSnapshot()?.epoch, reset.epoch);
    assert.equal(instance.getSnapshot()?.state.guests.length, 0);
    assert.equal(instance.getStatus().pending, false);
    assert.equal(persisted.getItem(SYNC_PENDING_KEY), null);
  } finally { instance.stop(); }
});

test('a pending old-epoch command checks its receipt and never enters a reset demonstration', async () => {
  const before = initial();
  const persisted = storage();
  const first = client(async (_url, init) => {
    if (init?.method !== 'POST') return json(before);
    throw new TypeError('offline');
  }, persisted, { retryLimit: 1 });
  await first.start();
  await assert.rejects(first.dispatch(enter), { code: 'PENDING_COMMAND' });
  first.stop();

  const reset = { ...initial(), revision: 10, epoch: crypto.randomUUID() };
  let posts = 0;
  let resets = 0;
  const second = client(async (_url, init) => {
    if (init?.method === 'POST') {
      posts++;
      const request = JSON.parse(String(init.body));
      assert.equal(request.epoch, before.epoch);
      assert.equal(request.expectedRevision, before.revision);
      return json({
        error: { code: 'EPOCH_CONFLICT', message: 'Reset' },
        snapshot: reset, principalId: reset.principalId,
      }, 409);
    }
    return json(reset);
  }, persisted, { onReset: () => { resets++; } });
  try {
    await second.start();
    assert.equal(posts, 1);
    assert.equal(resets, 1);
    assert.equal(second.getStatus().errorCode, 'EPOCH_CONFLICT');
    assert.equal(second.getStatus().pending, false);
    assert.equal(persisted.getItem(SYNC_PENDING_KEY), null);
    assert.equal(second.getSnapshot()?.state.guests.length, 0);
  } finally { second.stop(); }
});

test('a lost reset response recovers the reset receipt without resetting the room again', async () => {
  const before = initial();
  const after = { ...initial(), revision: 1, epoch: crypto.randomUUID() };
  const persisted = storage();
  let original!: SyncCommandRequest;
  const first = client(async (_url, init) => {
    if (init?.method !== 'POST') return json(before);
    original = JSON.parse(String(init.body));
    throw new TypeError('response lost after reset committed');
  }, persisted, { retryLimit: 1 });
  await first.start();
  await assert.rejects(first.dispatch({ type: 'reset' }), { code: 'PENDING_COMMAND' });
  first.stop();

  let posts = 0;
  const recovered: unknown[] = [];
  const second = client(async (_url, init) => {
    if (init?.method !== 'POST') return json(after);
    posts++;
    const request = JSON.parse(String(init.body));
    assert.deepEqual(request, original);
    return json({ ...after, commandId: request.commandId, result: null, replayed: true });
  }, persisted, { onRecoveredCommand: (command, result) => recovered.push({ command, result }) });
  try {
    await second.start();
    assert.equal(posts, 1);
    assert.equal(second.getSnapshot()?.revision, 1);
    assert.equal(second.getSnapshot()?.epoch, after.epoch);
    assert.equal(second.getStatus().pending, false);
    assert.deepEqual(recovered, [{ command: { type: 'reset' }, result: null }]);
  } finally { second.stop(); }
});

test('a delayed response from a previous login cannot replace the current account snapshot', async () => {
  const before = initial();
  const nextAccount = { ...before, principalId: 'waiter' };
  const executed = execute(before.state, enter);
  let reads = 0;
  let resolvePost!: (response: Response) => void;
  let sent!: SyncCommandRequest;
  const delayed = new Promise<Response>(resolve => { resolvePost = resolve; });
  const persisted = storage();
  const instance = client(async (_url, init) => {
    if (init?.method !== 'POST') return json(++reads === 1 ? before : nextAccount);
    sent = JSON.parse(String(init.body));
    return delayed;
  }, persisted, { retryLimit: 1 });
  try {
    await instance.start();
    const result = instance.dispatch(enter);
    const rejected = assert.rejects(result, { ambiguous: true });
    await instance.refresh();
    resolvePost(json({ ...before, revision: 1, state: executed.state, commandId: sent.commandId, result: executed.result, replayed: false }));
    await rejected;
    assert.equal(instance.getSnapshot()?.principalId, 'waiter');
    assert.equal(instance.getStatus().errorCode, 'SCOPE_CHANGED');
    assert.equal(instance.getStatus().pending, true);
    assert.notEqual(persisted.getItem(SYNC_PENDING_KEY), null);
  } finally { instance.stop(); }
});

test('a changed account cannot replay another account pending command', async () => {
  const before = initial();
  const persisted = storage();
  const first = client(async (_url, init) => {
    if (init?.method !== 'POST') return json(before);
    throw new TypeError('offline');
  }, persisted, { retryLimit: 1 });
  await first.start();
  await assert.rejects(first.dispatch(enter), { code: 'PENDING_COMMAND' });
  first.stop();

  let posts = 0;
  const second = client(async (_url, init) => {
    if (init?.method === 'POST') posts++;
    return json({ ...before, principalId: 'different-account' });
  }, persisted);
  try {
    await second.start();
    assert.equal(posts, 0);
    assert.equal(second.getStatus().errorCode, 'SCOPE_CHANGED');
    assert.equal(second.getStatus().pending, true);
    assert.notEqual(persisted.getItem(SYNC_PENDING_KEY), null);
    await assert.rejects(second.dispatch(enter), { code: 'PENDING_COMMAND' });
  } finally { second.stop(); }
});

test('unavailable browser storage prevents sending a command whose retry could be lost', async () => {
  const persisted = storage();
  const originalSet = persisted.setItem;
  persisted.setItem = (key, value) => {
    if (key === SYNC_PENDING_KEY) throw new Error('QuotaExceededError');
    originalSet(key, value);
  };
  let posts = 0;
  const instance = client(async (_url, init) => {
    if (init?.method === 'POST') posts++;
    return json(initial());
  }, persisted);
  try {
    await instance.start();
    await assert.rejects(instance.dispatch(enter), { code: 'STORAGE_UNAVAILABLE' });
    assert.equal(posts, 0);
    assert.equal(instance.getStatus().pending, false);
  } finally { instance.stop(); }
});
