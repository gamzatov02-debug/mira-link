import { test, expect, request, type APIRequestContext } from '@playwright/test';
import { cartItem, command, commandPath, envelope, join, login, origin, requestHeaders, snapshot, statePath } from './helpers';

let guest: APIRequestContext;
let waiter: APIRequestContext;
let other: APIRequestContext;

test.beforeEach(async () => {
  guest = await request.newContext({ baseURL: origin });
  waiter = await request.newContext({ baseURL: origin });
  other = await request.newContext({ baseURL: origin });
  await Promise.all([login(guest, 'guest'), login(waiter, 'waiter'), login(other, 'other')]);
  await command(guest, { type: 'reset' });
  await command(other, { type: 'reset' });
});

test.afterEach(async () => {
  await Promise.all([guest.dispose(), waiter.dispose(), other.dispose()]);
});

test('independent device sessions share persisted orders and status but cannot select another room', async () => {
  const guestId = await join(guest);
  await command(guest, { type: 'setCart', guestId, items: [cartItem] });
  const submitted = await command(guest, { type: 'submitOrder', guestId, key: crypto.randomUUID() });
  const orderId = submitted.result as string;
  expect((await snapshot(waiter)).state.orders.map(order => order.id)).toEqual([orderId]);
  await command(waiter, { type: 'posStatus', orderId, status: 'accepted' });
  expect((await snapshot(guest)).state.orders[0].executionStatus).toBe('accepted');
  expect((await snapshot(other)).state.orders).toHaveLength(0);
  const attemptedRoom = await other.get(`${statePath}?roomId=e2e-mira`);
  expect(attemptedRoom.status()).toBe(200);
  expect((await attemptedRoom.json()).roomId).toBe('e2e-other');
  expect((await snapshot(guest)).state.config.demoMode).toBe(true);
});

test('repeating a committed request after later writes returns the original result once', async () => {
  const guestId = await join(guest);
  await command(guest, { type: 'setCart', guestId, items: [cartItem] });
  const before = await snapshot(guest);
  const body = envelope(before, { type: 'submitOrder', guestId, key: crypto.randomUUID() });
  const first = await guest.post(commandPath, { data: body, headers: requestHeaders(before) });
  expect(first.status()).toBe(200);
  const firstResult = await first.json();
  await command(waiter, { type: 'posStatus', orderId: firstResult.result, status: 'accepted' });
  const repeated = await guest.post(commandPath, { data: body, headers: requestHeaders(before) });
  expect(repeated.status()).toBe(200);
  const replay = await repeated.json();
  expect(replay.replayed).toBe(true);
  expect(replay.result).toBe(firstResult.result);
  expect(replay.state.orders).toHaveLength(1);
  expect(replay.state.orders[0].executionStatus).toBe('accepted');

  const changedPayload = await guest.post(commandPath, {
    data: { ...body, command: { ...body.command, key: 'different-payload' } }, headers: requestHeaders(before),
  });
  expect(changedPayload.status()).toBe(409);
  expect((await changedPayload.json()).error.code).toBe('IDEMPOTENCY_CONFLICT');
});

test('concurrent writes return one conflict and an explicit retry preserves both carts', async () => {
  const firstGuest = await join(guest);
  const secondGuest = await join(waiter);
  const initial = await snapshot(guest);
  const waiterInitial = await snapshot(waiter);
  const left = envelope(initial, { type: 'setCart', guestId: firstGuest, items: [cartItem] });
  const right = envelope(initial, { type: 'setCart', guestId: secondGuest, items: [{ ...cartItem, quantity: 2 }] });
  const responses = await Promise.all([
    guest.post(commandPath, { data: left, headers: requestHeaders(initial) }),
    waiter.post(commandPath, { data: right, headers: requestHeaders(waiterInitial) }),
  ]);
  expect(responses.map(response => response.status()).sort()).toEqual([200, 409]);
  const loser = responses[0].status() === 409 ? { api: guest, body: left } : { api: waiter, body: right };
  const latest = await snapshot(loser.api);
  const retry = await loser.api.post(commandPath, {
    data: { ...loser.body, expectedRevision: latest.revision }, headers: requestHeaders(latest),
  });
  expect(retry.status()).toBe(200);
  const final = await snapshot(guest);
  expect(final.state.carts[firstGuest][0].quantity).toBe(1);
  expect(final.state.carts[secondGuest][0].quantity).toBe(2);
});

test('auth, cross-origin writes, malformed payloads and stale epochs fail without mutation', async () => {
  const anonymous = await request.newContext({ baseURL: origin });
  try {
    expect((await anonymous.get(statePath)).status()).toBe(401);
    expect((await anonymous.post(commandPath, { data: {}, headers: { Origin: origin } })).status()).toBe(401);
  } finally { await anonymous.dispose(); }
  const before = await snapshot(guest);
  const foreign = await guest.post(commandPath, {
    data: envelope(before, { type: 'reset' }), headers: { ...requestHeaders(before), Origin: 'https://unrelated.example' },
  });
  expect(foreign.status()).toBe(403);
  const malformed = await guest.post(commandPath, {
    data: { ...envelope(before, { type: 'setCart' }), expectedRevision: -1 }, headers: requestHeaders(before),
  });
  expect(malformed.status()).toBe(400);
  expect((await snapshot(guest)).revision).toBe(before.revision);
  await command(waiter, { type: 'reset' });
  const stale = await guest.post(commandPath, {
    data: envelope(before, { type: 'enterTableByToken', token: 'mira-table-12', confirm: true }),
    headers: requestHeaders(before),
  });
  expect(stale.status()).toBe(409);
  expect((await stale.json()).error.code).toBe('EPOCH_CONFLICT');
  expect((await snapshot(guest)).state.guests).toHaveLength(0);
});

test('a command prepared by a previous account cannot run under a different same-room login', async () => {
  const prepared = await snapshot(guest);
  const response = await waiter.post(commandPath, {
    data: envelope(prepared, { type: 'enterTableByToken', token: 'mira-table-12', confirm: true }),
    headers: requestHeaders(prepared),
  });
  expect(response.status()).toBe(409);
  expect((await response.json()).error.code).toBe('SCOPE_CONFLICT');
  expect((await snapshot(guest)).revision).toBe(prepared.revision);
  expect((await snapshot(waiter)).state.guests).toHaveLength(0);
});

test('a fresh envelope revision cannot overwrite or submit a cart from a stale screen', async () => {
  const guestId = await join(guest);
  await command(guest, { type: 'setCart', guestId, items: [cartItem] });
  const rendered = await snapshot(guest);
  await command(waiter, { type: 'setCart', guestId, items: [{ ...cartItem, quantity: 2 }] });
  const refreshed = await snapshot(guest);
  const staleItems = rendered.state.carts[guestId];

  for (const action of [
    { type: 'setCart', guestId, items: [{ ...cartItem, quantity: 3 }], expectedItems: staleItems },
    { type: 'submitOrder', guestId, key: crypto.randomUUID(), expectedItems: staleItems },
  ]) {
    const response = await guest.post(commandPath, {
      data: envelope(refreshed, action), headers: requestHeaders(refreshed),
    });
    expect(response.status()).toBe(422);
    expect((await response.json()).error.code).toBe('DOMAIN_REJECTED');
  }

  const untouched = await snapshot(guest);
  expect(untouched.revision).toBe(refreshed.revision);
  expect(untouched.state.carts[guestId][0].quantity).toBe(2);
  expect(untouched.state.orders).toHaveLength(0);
  await command(guest, { type: 'submitOrder', guestId, key: crypto.randomUUID() });
  const submitted = await snapshot(waiter);
  expect(submitted.state.orders).toHaveLength(1);
  expect(submitted.state.orders[0].items[0].quantity).toBe(2);
});
