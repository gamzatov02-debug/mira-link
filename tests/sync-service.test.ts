import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SyncService, type SyncPrincipal} from '../lib/sync/service';
import {SqliteSyncRepository} from '../lib/sync/sqlite-repository';
import type {SyncRepository} from '../lib/sync/repository';
import type {SyncCommandRequest, SyncIdentitySnapshot} from '../lib/sync/protocol';
import {SyncError} from '../lib/sync/errors';
import {parseSyncCommand} from '../lib/sync/validation';
import type {Command} from '../lib/domain/engine';

const guest = {roomId: 'restaurant-a', principalId: 'guest'};
const waiter = {...guest, principalId: 'waiter'};
const item = {productId: 'p1', quantity: 1, modifierIds: [], comment: ''};
const isError = (code: string) => (error: unknown) => error instanceof SyncError && error.code === code;

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'mira-sync-service-'));
  const path = join(directory, 'state.sqlite');
  const connections: SqliteSyncRepository[] = [];
  const open = () => {
    const repository = new SqliteSyncRepository(new DatabaseSync(path));
    connections.push(repository);
    return {repository, service: new SyncService(repository)};
  };
  t.after(() => {
    for (const repository of connections) { try { repository.close(); } catch { /* Already closed in restart test. */ } }
    rmSync(directory, {recursive: true, force: true});
  });
  return {open, ...open()};
}

function request(snapshot: SyncIdentitySnapshot, command: Command): SyncCommandRequest {
  const guarded = ['setCart', 'submitOrder'].includes(command.type) && !Object.hasOwn(command, 'expectedItems')
    ? {...command, expectedItems: structuredClone(snapshot.state.carts[command.guestId] ?? [])}
    : command;
  return {commandId: crypto.randomUUID(), epoch: snapshot.epoch, expectedRevision: snapshot.revision, command: guarded};
}

async function apply(service: SyncService, command: Command, principal: SyncPrincipal = guest) {
  return service.command(principal, request(await service.read(principal), command));
}

async function joinTable(service: SyncService, principal = guest) {
  const response = await apply(service, {type: 'enterTableByToken', token: 'mira-table-12', confirm: true}, principal);
  return (response.result as {guestId: string}).guestId;
}

test('independent services persist guest order, waiter status and server price snapshots', async t => {
  const {service, open} = fixture(t);
  const staff = open().service;
  const guestId = await joinTable(service);
  await apply(service, {type: 'setCart', guestId, items: [item]});
  const response = await apply(service, {type: 'submitOrder', guestId, key: 'client-key'});
  const orderId = response.result as string;
  assert.equal((await staff.read(waiter)).state.orders[0].id, orderId);
  assert.equal(response.state.orders[0].items[0].unitPriceSnapshot, response.state.products[0].price);
  await apply(staff, {type: 'posStatus', orderId, status: 'accepted'}, waiter);
  assert.equal((await service.read(guest)).state.orders[0].executionStatus, 'accepted');
  assert.equal((await service.read(guest)).state.config.demoMode, true);
  assert.deepEqual((await service.read({...guest, roomId: 'restaurant-b'})).state.orders, []);
});

test('two simultaneous table entries create one visit and require explicit join after conflict', async t => {
  const {service, open} = fixture(t);
  const second = open().service;
  const base = await service.read(guest);
  const a = request(base, {type: 'enterTableByToken', token: 'mira-table-12'});
  const b = request(base, {type: 'enterTableByToken', token: 'mira-table-12'});
  const results = await Promise.allSettled([service.command(guest, a), second.command(waiter, b)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected' && isError('REVISION_CONFLICT')(result.reason)).length, 1);
  const current = await service.read(guest);
  assert.equal(current.state.sessions.length, 1);
  assert.equal(current.state.guests.length, 1);
  const loser = results[0].status === 'rejected' ? {service, principal: guest, command: a} : {service: second, principal: waiter, command: b};
  const joinPrompt = await loser.service.command(loser.principal, {...loser.command, expectedRevision: current.revision});
  assert.deepEqual(joinPrompt.result, {requiresJoin: true});
  assert.equal(joinPrompt.state.guests.length, 1);
  const replay = await loser.service.command(loser.principal, {...loser.command, expectedRevision: current.revision});
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, {requiresJoin: true});
});

test('concurrent different orders never overwrite each other; explicit conflict retry retains both', async t => {
  const {service, open} = fixture(t);
  const other = open().service;
  const firstGuest = await joinTable(service);
  const secondGuest = await joinTable(other, waiter);
  await apply(service, {type: 'setCart', guestId: firstGuest, items: [item]});
  await apply(other, {type: 'setCart', guestId: secondGuest, items: [{...item, quantity: 2}]}, waiter);
  const base = await service.read(guest);
  const a = request(base, {type: 'submitOrder', guestId: firstGuest, key: 'same-local-key'});
  const b = request(base, {type: 'submitOrder', guestId: secondGuest, key: 'same-local-key'});
  const results = await Promise.allSettled([service.command(guest, a), other.command(waiter, b)]);
  assert.equal(results.filter(value => value.status === 'fulfilled').length, 1);
  const next = await service.read(guest);
  const loser = results[0].status === 'rejected' ? {service, principal: guest, command: a} : {service: other, principal: waiter, command: b};
  await loser.service.command(loser.principal, {...loser.command, expectedRevision: next.revision});
  const final = await service.read(guest);
  assert.equal(final.state.orders.length, 2);
  assert.deepEqual(final.state.orders.map(order => order.items[0].quantity).sort(), [1, 2]);
  assert.equal(new Set(final.state.orders.map(order => order.idempotencyKey)).size, 2);
});

test('lost response and simultaneous duplicate submission return one durable result after restart', async t => {
  const {service, repository, open} = fixture(t);
  const guestId = await joinTable(service);
  await apply(service, {type: 'setCart', guestId, items: [item]});
  const command = request(await service.read(guest), {type: 'submitOrder', guestId, key: 'order'});
  const responses = await Promise.all([service.command(guest, command), open().service.command(guest, command)]);
  assert.equal(responses[0].result, responses[1].result);
  repository.close();
  const restarted = open().service;
  const replay = await restarted.command(guest, command);
  assert.equal(replay.replayed, true);
  assert.equal(replay.result, responses[0].result);
  assert.equal(replay.state.orders.length, 1);
  assert.equal(replay.state.events.filter(event => event.type === 'ORDER_CREATED').length, 1);
});

test('receipt committed between receipt lookup and state read is still replayed', async t => {
  const {service, repository} = fixture(t);
  const command = request(await service.read(guest), {type: 'enterTableByToken', token: 'mira-table-12'});
  let first = true;
  const racingRepository: SyncRepository = {
    load: room => repository.load(room), initialize: snapshot => repository.initialize(snapshot),
    commit: (...args) => repository.commit(...args),
    async findReceipt(...args) {
      const found = await repository.findReceipt(...args);
      if (first) { first = false; await service.command(guest, command); }
      return found;
    },
  };
  const replay = await new SyncService(racingRepository).command(guest, command);
  assert.equal(replay.replayed, true);
  assert.equal(replay.state.guests.length, 1);
  assert.deepEqual(replay.result, {guestId: replay.state.guests[0].id});
});

test('same id with different payload is rejected; JSON key ordering is irrelevant', async t => {
  const {service} = fixture(t);
  const command = request(await service.read(guest), {type: 'enterTableByToken', token: 'mira-table-12', registered: false});
  const original = await service.command(guest, command);
  const replay = await service.command(guest, {...command, command: {registered: false, token: 'mira-table-12', type: 'enterTableByToken'}});
  assert.equal(replay.result && (replay.result as {guestId: string}).guestId, (original.result as {guestId: string}).guestId);
  await assert.rejects(service.command(guest, {...command, command: {...command.command, registered: true}}), isError('IDEMPOTENCY_CONFLICT'));
  assert.equal((await service.read(guest)).state.guests.length, 1);
});

test('reset preserves monotonic server revision and forbids old-epoch commands and results', async t => {
  const {service} = fixture(t);
  const join = request(await service.read(guest), {type: 'enterTableByToken', token: 'mira-table-12'});
  await service.command(guest, join);
  const old = await service.read(guest);
  const reset = request(old, {type: 'reset'});
  const fresh = await service.command(guest, reset);
  assert.equal(fresh.revision, old.revision + 1);
  assert.equal(fresh.state.revision, 0);
  assert.notEqual(fresh.epoch, old.epoch);
  // Lost reset response is safe to replay, without resetting again.
  const resetReplay = await service.command(guest, reset);
  assert.equal(resetReplay.replayed, true);
  assert.equal(resetReplay.revision, fresh.revision);
  await assert.rejects(service.command(guest, join), isError('EPOCH_CONFLICT'));
  await assert.rejects(service.command(guest, request(old, {type: 'favorite', id: 'mira'})), isError('EPOCH_CONFLICT'));
  assert.equal((await service.read(guest)).state.guests.length, 0);
});

test('same transport ID is scoped to the authenticated principal and server room', async t => {
  const {service} = fixture(t);
  const first = request(await service.read(guest), {type: 'enterTableByToken', token: 'mira-table-12', confirm: true});
  await service.command(guest, first);
  const latest = await service.read(waiter);
  const second = await service.command(waiter, {...first, expectedRevision: latest.revision});
  assert.equal(second.state.guests.length, 2);
  assert.equal(second.replayed, false);
  const otherRoom = {...guest, roomId: 'other-restaurant'};
  const empty = await service.read(otherRoom);
  const third = await service.command(otherRoom, {...first, epoch: empty.epoch, expectedRevision: 0});
  assert.equal(third.state.guests.length, 1);
});

test('stale full-cart replacement is rejected without rebasing over another device', async t => {
  const {service} = fixture(t);
  const guestId = await joinTable(service);
  const old = await service.read(guest);
  await apply(service, {type: 'setCart', guestId, items: [{...item, quantity: 3}]});
  await assert.rejects(service.command(guest, request(old, {type: 'setCart', guestId, items: [item]})), isError('REVISION_CONFLICT'));
  assert.equal((await service.read(guest)).state.carts[guestId][0].quantity, 3);
});

test('a fresh transport revision cannot overwrite a cart built from an older rendered draft', async t => {
  const {service, repository, open} = fixture(t);
  const guestId = await joinTable(service);
  const rendered = await apply(service, {type: 'setCart', guestId, items: [item]});
  await apply(open().service, {type: 'setCart', guestId, items: [{...item, quantity: 3}]}, waiter);
  const latest = await service.read(guest);
  const command = request(latest, {
    type: 'setCart', guestId, expectedItems: rendered.state.carts[guestId], items: [{...item, quantity: 2}],
  });
  await assert.rejects(service.command(guest, command), error => {
    assert.ok(error instanceof SyncError);
    assert.equal(error.code, 'DOMAIN_REJECTED');
    assert.equal(error.status, 422);
    assert.equal(error.message, 'Корзина изменилась на другом устройстве. Проверьте состав и повторите действие.');
    return true;
  });
  assert.deepEqual(await service.read(guest), latest);
  assert.equal(await repository.findReceipt(guest.roomId, guest.principalId, command.commandId), null);
});

test('an unchanged guest cart can be edited after another guest changes their cart', async t => {
  const {service, open} = fixture(t);
  const guestId = await joinTable(service);
  const otherGuestId = await joinTable(service, waiter);
  const rendered = await apply(service, {type: 'setCart', guestId, items: [item]});
  await apply(open().service, {type: 'setCart', guestId: otherGuestId, items: [{...item, quantity: 4}]}, waiter);
  const latest = await service.read(guest);
  // Semantic item equality must not depend on object property insertion order.
  const expectedItems = rendered.state.carts[guestId].map(value => ({
    comment: value.comment, modifierIds: value.modifierIds, quantity: value.quantity, productId: value.productId,
  }));
  const changed = await service.command(guest, request(latest, {
    type: 'setCart', guestId, expectedItems, items: [{...item, quantity: 2}],
  }));
  assert.equal(changed.state.carts[guestId][0].quantity, 2);
  assert.equal(changed.state.carts[otherGuestId][0].quantity, 4);
});

test('submitting an older rendered cart is rejected even with the latest transport revision', async t => {
  const {service, repository, open} = fixture(t);
  const guestId = await joinTable(service);
  const rendered = await apply(service, {type: 'setCart', guestId, items: [item]});
  await apply(open().service, {type: 'setCart', guestId, items: [{...item, quantity: 2}]}, waiter);
  const latest = await service.read(guest);
  const command = request(latest, {
    type: 'submitOrder', guestId, key: 'stale-render-order', expectedItems: rendered.state.carts[guestId],
  });
  await assert.rejects(service.command(guest, command), isError('DOMAIN_REJECTED'));
  const after = await service.read(guest);
  assert.deepEqual(after, latest);
  assert.equal(after.state.orders.length, 0);
  assert.equal(after.state.carts[guestId][0].quantity, 2);
  assert.equal(await repository.findReceipt(guest.roomId, guest.principalId, command.commandId), null);
});

test('failed domain command leaves state and receipt untouched', async t => {
  const {service, repository} = fixture(t);
  const before = await service.read(guest);
  const command = request(before, {type: 'submitOrder', guestId: 'missing', key: 'order'});
  await assert.rejects(service.command(guest, command), isError('DOMAIN_REJECTED'));
  assert.deepEqual(await service.read(guest), before);
  assert.equal(await repository.findReceipt(guest.roomId, guest.principalId, command.commandId), null);
});

test('closed-room demo payments are idempotent and only simulated domain state changes', async t => {
  const {service} = fixture(t);
  const guestId = await joinTable(service);
  await apply(service, {type: 'setCart', guestId, items: [item]});
  await apply(service, {type: 'submitOrder', guestId, key: 'order'});
  const part = await apply(service, {type: 'createSplit', guestId, mode: 'all', itemIds: []});
  const payment = await apply(service, {type: 'createPaymentIntent', guestId, partId: part.result, method: 'online', bonuses: 0, tips: 0});
  const confirmation = request(await service.read(guest), {type: 'confirmPayment', id: payment.result, source: 'payment'});
  await service.command(guest, confirmation);
  const duplicate = await service.command(guest, confirmation);
  assert.equal(duplicate.state.payments[0].status, 'succeeded');
  assert.equal(duplicate.state.financialSplits.length, 1);
  assert.equal(duplicate.state.config.demoMode, true);
});

test('runtime validation rejects unknown actions, forged fields and unbounded values', () => {
  const envelope = {commandId: crypto.randomUUID(), epoch: crypto.randomUUID(), expectedRevision: 0};
  for (const command of [
    {type: 'executeSql', sql: 'DELETE FROM sync_rooms'},
    {type: 'reset', roomId: 'another-room'},
    {type: 'setCart', guestId: 'guest', items: [item]},
    {type: 'submitOrder', guestId: 'guest', key: 'missing-cart-precondition'},
    {type: 'setCart', guestId: 'guest', expectedItems: [], items: [{...item, quantity: -1}]},
    {type: 'setCart', guestId: 'guest', expectedItems: [], items: [{...item, comment: 'x'.repeat(2001)}]},
    {type: 'setCommission', rate: Number.NaN},
    {type: 'setSimulator', delay: 5001, posError: false},
  ]) assert.throws(() => parseSyncCommand({...envelope, command}), isError('INVALID_COMMAND'));
  assert.throws(() => parseSyncCommand({...envelope, expectedRevision: 0.5, command: {type: 'reset'}}), isError('INVALID_COMMAND'));
  assert.throws(() => parseSyncCommand({...envelope, roomId: 'forged', command: {type: 'reset'}}), isError('INVALID_COMMAND'));
});
