'use client';

import {dispatch, getState, getDomainBoundary} from './store';
import type {Command} from './domain/engine';
import type {ExecutionStatus, OperationalActorContext, Product, State} from './domain/model';

export type DemoAdapterRuntime = {
  getState: () => State;
  getDomainBoundary: () => string;
  dispatch: (command: Command, expectedBoundary?: string) => Promise<unknown>;
  wait?: (milliseconds: number) => Promise<void>;
};
const defaultRuntime: DemoAdapterRuntime = {getState, getDomainBoundary, dispatch};

function assertDemoMode(runtime: DemoAdapterRuntime) {
  if (runtime.getState().config.demoMode !== true) {
    throw new Error('Демонстрационные адаптеры недоступны для реальных заказов и платежей.');
  }
}

async function pause(runtime: DemoAdapterRuntime) {
  assertDemoMode(runtime);
  const boundary = runtime.getDomainBoundary();
  const wait = runtime.wait ?? ((milliseconds: number) => new Promise<void>(resolve => setTimeout(resolve, milliseconds)));
  await wait(runtime.getState().simulator.delay);
  assertDemoMode(runtime);
  if (runtime.getDomainBoundary() !== boundary) {
    throw new Error('Демо сброшено или аккаунт изменился. Откройте актуальный заказ и повторите действие.');
  }
  return boundary;
}

export interface POSAdapter {
  syncMenu(): Promise<Product[]>;
  submitOrder(orderId: string, actor?: OperationalActorContext): Promise<void>;
  getOrderStatus(orderId: string): Promise<ExecutionStatus | undefined>;
  confirmCashPayment(paymentId: string, actor?: OperationalActorContext): Promise<void>;
}

/** Simulation only; all mutations use the selected local/server command store. */
export class DemoPOSAdapter implements POSAdapter {
  constructor(private readonly runtime: DemoAdapterRuntime = defaultRuntime) {}
  async syncMenu() { await pause(this.runtime); return this.runtime.getState().products; }
  async submitOrder(orderId: string, actor?: OperationalActorContext) {
    const boundary = await pause(this.runtime);
    await this.runtime.dispatch({type: 'posStatus', orderId, status: this.runtime.getState().simulator.posError ? 'error' : 'accepted', actor}, boundary);
  }
  async getOrderStatus(id: string) {
    assertDemoMode(this.runtime);
    return this.runtime.getState().orders.find(order => order.id === id)?.executionStatus;
  }
  async confirmCashPayment(id: string, actor?: OperationalActorContext) {
    const boundary = await pause(this.runtime);
    await this.runtime.dispatch({type: 'confirmPayment', id, source: 'pos', actor}, boundary);
  }
}

export interface PaymentAdapter { confirm(id: string, success: boolean): Promise<void>; }

/** No gateway, webhook, credentials, or external payment request is involved. */
export class DemoPaymentAdapter implements PaymentAdapter {
  constructor(private readonly runtime: DemoAdapterRuntime = defaultRuntime) {}
  async confirm(id: string, success = true) {
    const boundary = await pause(this.runtime);
    await this.runtime.dispatch({type: success ? 'confirmPayment' : 'failPayment', id, source: 'payment'}, boundary);
  }
}

export interface TaxiAdapter { request(destination: string): Promise<string>; }

export class DemoTaxiAdapter implements TaxiAdapter {
  constructor(private readonly runtime: DemoAdapterRuntime = defaultRuntime) {}
  async request(destination: string) {
    await pause(this.runtime);
    return `Демо: поездка до «${destination}» рассчитана. Машина не вызвана.`;
  }
}
