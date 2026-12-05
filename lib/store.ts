'use client';

import {useSyncExternalStore} from 'react';
import type {State} from './domain/model';
import {seed} from './domain/seed';
import {execute, assertInvariants, type Command} from './domain/engine';
import {normalizeState} from './domain/migrations';
import {SyncClient} from './sync/client';
import type {SyncStatus} from './sync/protocol';

const configuredMode = process.env.NEXT_PUBLIC_MIRA_SYNC_MODE;
export const domainMode = configuredMode === undefined || configuredMode === '' || configuredMode === 'local'
  ? 'local' : configuredMode === 'server' ? 'server' : 'invalid';

let state = seed();
const initial = state;
const listeners = new Set<() => void>();
let started = false;
let channel: BroadcastChannel | undefined;
let remote: SyncClient | undefined;
let localGeneration = 0;
const KEY = 'mira-link-demo-v1';
const emit = () => listeners.forEach(listener => listener());
const initialSyncStatus: SyncStatus = domainMode === 'local'
  ? {mode: 'local', phase: 'synced', ready: true, pending: false, message: '', retryable: false}
  : domainMode === 'server'
    ? {mode: 'server', phase: 'connecting', ready: false, pending: false, message: 'Подключение к общему демо…', retryable: false}
    : {mode: 'invalid', phase: 'error', ready: false, pending: false, message: 'Режим хранения настроен некорректно. Обратитесь к администратору.', retryable: false};
let syncStatus = initialSyncStatus;

function readLocal() {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const next = normalizeState(JSON.parse(raw));
      assertInvariants(next);
      const reset = next.revision === 0 && state.revision > 0;
      state = next;
      if (reset) window.dispatchEvent(new Event('mira-reset'));
    }
  } catch { /* Invalid saved demo never becomes domain truth. */ }
}

function resetDeviceContext() {
  sessionStorage.removeItem('mira-guest');
  sessionStorage.removeItem('mira-waiter-auth-context-v1');
  window.dispatchEvent(new Event('mira-reset'));
}

function start() {
  if (started || typeof window === 'undefined') return;
  started = true;
  if (domainMode === 'invalid') return;
  if (domainMode === 'server') {
    let storage: Storage;
    try { storage = window.sessionStorage; }
    catch {
      syncStatus = {...syncStatus, phase: 'error', ready: false, errorCode: 'STORAGE_UNAVAILABLE',
        message: 'Хранилище этой вкладки недоступно. Разрешите хранение данных, чтобы надёжно отправлять действия.'};
      queueMicrotask(emit);
      return;
    }
    remote = new SyncClient({
      fetch: window.fetch.bind(window),
      storage,
      onSnapshot(snapshot) { state = snapshot.state; emit(); },
      onStatus(status) { syncStatus = status; emit(); },
      onReset: resetDeviceContext,
      onConfirmedCommand(command, result) {
        if (command.type === 'enterTableByToken' && result && typeof result === 'object' &&
          'guestId' in result && typeof result.guestId === 'string') {
          sessionStorage.setItem('mira-guest', result.guestId);
        }
        if (command.type === 'authenticateEmployee' && typeof result === 'string') {
          sessionStorage.setItem('mira-waiter-auth-context-v1', result);
        }
      },
      onRecoveredCommand(command, result) {
        window.dispatchEvent(new CustomEvent('mira-sync-recovered', {detail: {command, result}}));
      },
    });
    void remote.start();
    window.addEventListener('online', () => { void remote?.retry(); });
    window.addEventListener('focus', () => { void remote?.refresh(); });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void remote?.refresh();
    });
    return;
  }

  // The autonomous demonstration retains its existing storage and lock contract.
  window.addEventListener('mira-reset', () => { localGeneration += 1; });
  readLocal();
  if ('BroadcastChannel' in window) {
    channel = new BroadcastChannel(KEY);
    channel.onmessage = () => { readLocal(); emit(); };
  }
  window.addEventListener('storage', event => {
    if (event.key === KEY) { readLocal(); emit(); }
  });
}

export const getState = (): State => {
  start();
  if (domainMode !== 'local' && !syncStatus.ready) {
    throw new Error('Сначала дождитесь подключения к общему демо.');
  }
  return state;
};

/** Async simulators must not apply an old entity ID after a reset/account change. */
export const getDomainBoundary = () => {
  start();
  if (domainMode === 'local') return `local:${localGeneration}`;
  const snapshot = remote?.getSnapshot();
  if (!snapshot || !syncStatus.ready) throw new Error('Сначала дождитесь подключения к общему демо.');
  return `${snapshot.roomId}:${snapshot.principalId}:${snapshot.epoch}`;
};

export async function dispatch(command: Command, expectedBoundary?: string) {
  start();
  const checkBoundary = () => {
    if (expectedBoundary !== undefined && getDomainBoundary() !== expectedBoundary) {
      throw new Error('Демо сброшено или аккаунт изменился. Откройте актуальный заказ и повторите действие.');
    }
  };
  if (domainMode === 'invalid') throw new Error(syncStatus.message);
  if (domainMode === 'server') {
    if (!remote) throw new Error('Общее демо доступно после открытия страницы в браузере.');
    checkBoundary();
    return remote.dispatch(command);
  }
  const run = () => {
    readLocal();
    // A simulator may have waited for a Web Lock after its delay completed.
    // Recheck the captured generation inside the critical section itself.
    checkBoundary();
    const next = execute(state, command);
    localStorage.setItem(KEY, JSON.stringify(next.state));
    state = next.state;
    channel?.postMessage({revision: state.revision});
    emit();
    if (command.type === 'reset') window.dispatchEvent(new Event('mira-reset'));
    return next.result;
  };
  if (navigator.locks) return navigator.locks.request(KEY, run);
  throw new Error('Для безопасного демо нужен современный браузер с Web Locks');
}

const subscribe = (listener: () => void) => {
  start();
  listeners.add(listener);
  queueMicrotask(listener);
  return () => { listeners.delete(listener); };
};

export function useDomain() {
  return useSyncExternalStore(subscribe, () => state, () => initial);
}

export function useSyncStatus() {
  return useSyncExternalStore(subscribe, () => syncStatus, () => initialSyncStatus);
}

export async function retrySync() {
  start();
  await remote?.retry();
}
