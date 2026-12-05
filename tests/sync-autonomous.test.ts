import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { seed } from '../lib/domain/seed';
import type { DemoAdapterRuntime } from '../lib/adapters';

const entries = new Map<string, string>();
let lockRequests = 0;
let networkRequests = 0;
let store: typeof import('../lib/store');
let adapters: typeof import('../lib/adapters');
const replacedGlobals = ['window', 'localStorage', 'navigator', 'fetch'] as const;
const descriptors = new Map(replacedGlobals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
const previousMode = process.env.NEXT_PUBLIC_MIRA_SYNC_MODE;

before(async () => {
  process.env.NEXT_PUBLIC_MIRA_SYNC_MODE = 'local';
  const browser = new EventTarget();
  const values = {
    window: browser,
    localStorage: {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => { entries.set(key, value); },
      removeItem: (key: string) => { entries.delete(key); },
    },
    navigator: { locks: { request: async (_key: string, run: () => unknown) => { lockRequests++; return run(); } } },
    fetch: async () => { networkRequests++; throw new Error('Autonomous demonstration attempted network access'); },
  };
  for (const key of replacedGlobals) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: values[key] });
  // Delayed imports ensure mode selection sees the simulated browser and local
  // setting. The test runner bundles application modules, leaving React external.
  store = await import('../lib/store');
  adapters = await import('../lib/adapters');
});

after(() => {
  for (const key of replacedGlobals) {
    const descriptor = descriptors.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  if (previousMode === undefined) delete process.env.NEXT_PUBLIC_MIRA_SYNC_MODE;
  else process.env.NEXT_PUBLIC_MIRA_SYNC_MODE = previousMode;
});

async function order() {
  const joined = await store.dispatch({ type: 'enterTableByToken', token: 'mira-table-12', confirm: true, registered: false });
  const guestId = joined.guestId as string;
  await store.dispatch({ type: 'setCart', guestId, items: [{ productId: 'p1', quantity: 1, modifierIds: [], comment: '' }] });
  const orderId = await store.dispatch({ type: 'submitOrder', guestId, key: crypto.randomUUID() }) as string;
  return { guestId, orderId };
}

test('autonomous local store preserves orders, simulated POS and payments with no network or database', async () => {
  assert.equal(store.domainMode, 'local');
  await store.dispatch({ type: 'reset' });
  await store.dispatch({ type: 'setSimulator', delay: 0, posError: false });
  const { guestId, orderId } = await order();
  const pos = new adapters.DemoPOSAdapter();
  await pos.submitOrder(orderId);
  assert.equal(await pos.getOrderStatus(orderId), 'accepted');
  const partId = await store.dispatch({ type: 'createSplit', guestId, mode: 'own', itemIds: [] });
  const paymentId = await store.dispatch({ type: 'createPaymentIntent', guestId, partId, method: 'online', bonuses: 0, tips: 0 });
  await new adapters.DemoPaymentAdapter().confirm(paymentId, true);
  assert.equal(store.getState().payments[0].status, 'succeeded');

  await store.dispatch({ type: 'setCart', guestId, items: [{ productId: 'p2', quantity: 1, modifierIds: [], comment: '' }] });
  await store.dispatch({ type: 'submitOrder', guestId, key: crypto.randomUUID() });
  const cashPart = await store.dispatch({ type: 'createSplit', guestId, mode: 'own', itemIds: [] });
  const cashPayment = await store.dispatch({ type: 'createPaymentIntent', guestId, partId: cashPart, method: 'cash', bonuses: 0, tips: 0 });
  await pos.confirmCashPayment(cashPayment);
  assert.equal(store.getState().payments[1].status, 'succeeded');
  assert.match(await new adapters.DemoTaxiAdapter().request('офис'), /Машина не вызвана/);
  const persisted = JSON.parse(entries.get('mira-link-demo-v1')!);
  assert.equal(persisted.orders.length, 2);
  assert.equal(persisted.payments.filter((payment: { status: string }) => payment.status === 'succeeded').length, 2);
  assert.equal(persisted.config.demoMode, true);
  assert.ok(lockRequests > 0);
  assert.equal(networkRequests, 0);
  assert.deepEqual([...entries.keys()], ['mira-link-demo-v1']);
});

test('a delayed local POS simulation cannot confirm a recycled order ID after reset', async () => {
  await store.dispatch({ type: 'reset' });
  await store.dispatch({ type: 'setSimulator', delay: 100, posError: false });
  const first = await order();
  const boundary = store.getDomainBoundary();
  const pending = new adapters.DemoPOSAdapter().submitOrder(first.orderId);
  const rejected = assert.rejects(pending, /Демо сброшено или аккаунт изменился/);
  await store.dispatch({ type: 'reset' });
  await store.dispatch({ type: 'setSimulator', delay: 0, posError: false });
  const second = await order();
  assert.equal(second.orderId, first.orderId, 'The regression intentionally recreates the old identifier');
  assert.notEqual(store.getDomainBoundary(), boundary);
  await rejected;
  await assert.rejects(
    store.dispatch({ type: 'posStatus', orderId: first.orderId, status: 'accepted' }, boundary),
    /сброшено|изменил/u,
  );
  assert.equal(store.getState().orders[0].executionStatus, 'submitted');
  assert.equal(networkRequests, 0);
});

test('all delayed demo money/POS mutations reject a boundary change and real-mode states', async () => {
  for (const action of ['submit', 'cash', 'payment'] as const) {
    const state = seed();
    let boundary = 'first-demo';
    let release!: () => void;
    let dispatched = 0;
    const runtime: DemoAdapterRuntime = {
      getState: () => state,
      getDomainBoundary: () => boundary,
      dispatch: async () => { dispatched++; },
      wait: () => new Promise(resolve => { release = resolve; }),
    };
    const pos = new adapters.DemoPOSAdapter(runtime);
    const payment = new adapters.DemoPaymentAdapter(runtime);
    const pending = action === 'submit' ? pos.submitOrder('order-1') : action === 'cash' ? pos.confirmCashPayment('payment-1') : payment.confirm('payment-1', true);
    const rejected = assert.rejects(pending, /Демо сброшено или аккаунт изменился/);
    boundary = 'new-demo';
    release();
    await rejected;
    assert.equal(dispatched, 0);
    state.config.demoMode = false;
    await assert.rejects(pos.submitOrder('order-1'), /недоступны для реальных заказов/);
    await assert.rejects(payment.confirm('payment-1', true), /недоступны для реальных заказов/);
    assert.equal(dispatched, 0);
  }
});
