import assert from 'node:assert/strict';
import {test, before, after} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {createSyncHandlers} from '../lib/sync/http';
import {SqliteSyncRepository} from '../lib/sync/sqlite-repository';
import {createDemoSession, DEMO_SESSION_COOKIE} from '../lib/demo-auth/session';
import type {SyncErrorBody, SyncIdentitySnapshot} from '../lib/sync/protocol';

const origin = 'https://demo.mira.test';
const path = `${origin}/demo/api/sync/commands`;
const original = {...process.env};
let cookie: string;
let otherCookie: string;
before(async () => {
  process.env.NEXT_PUBLIC_MIRA_SYNC_MODE = 'server';
  process.env.MIRA_SYNC_ALLOWED_ORIGIN = origin;
  process.env.MIRA_SYNC_ROOMS = JSON.stringify({tester: 'mira-test', other: 'other-test'});
  process.env.DEMO_AUTH_USERS = JSON.stringify({tester: 'unit-test-only', other: 'unit-test-only', unassigned: 'unit-test-only'});
  process.env.DEMO_AUTH_SESSION_SECRET = 'unit-test-session-secret-with-more-than-thirty-two-characters';
  cookie = `${DEMO_SESSION_COOKIE}=${await createDemoSession('tester')}`;
  otherCookie = `${DEMO_SESSION_COOKIE}=${await createDemoSession('other')}`;
});
after(() => {
  for (const key of ['NEXT_PUBLIC_MIRA_SYNC_MODE', 'MIRA_SYNC_ALLOWED_ORIGIN', 'MIRA_SYNC_ROOMS', 'DEMO_AUTH_USERS', 'DEMO_AUTH_SESSION_SECRET']) {
    if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
  }
});

const post = (body: string, extra?: Record<string, string>, url = path) => new Request(url, {
  method: 'POST', headers: {cookie, origin, 'content-type': 'application/json', 'x-mira-sync-scope': 'mira-test:tester', ...extra}, body,
});
const errorCode = async (response: Response) => (await response.json() as SyncErrorBody).error.code;

test('unauthenticated or tampered sessions cannot initialize storage in development either', async () => {
  let opened = 0;
  const handlers = createSyncHandlers(async () => { opened++; throw new Error('must not open'); });
  for (const request of [
    new Request(`${origin}/demo/api/sync/state`),
    new Request(`${origin}/demo/api/sync/state`, {headers: {cookie: `${cookie}tampered`}}),
    post('{}', {cookie: ''}),
  ]) {
    const result = await handlers[request.method === 'GET' ? 'GET' : 'POST'](request);
    assert.equal(result.status, 401);
    assert.equal(await errorCode(result), 'AUTH_REQUIRED');
    assert.match(result.headers.get('cache-control')!, /no-store/);
  }
  assert.equal(opened, 0);
});

test('cross-origin, absent Origin and mismatched account scope never reach storage', async () => {
  let opened = 0;
  const handlers = createSyncHandlers(async () => { opened++; throw new Error('must not open'); });
  assert.equal((await handlers.POST(post('{}', {origin: 'https://evil.test'}))).status, 403);
  assert.equal((await handlers.POST(post('{}', {origin: 'null'}))).status, 403);
  assert.equal((await handlers.POST(post('{}', {origin: ''}))).status, 403);
  assert.equal((await handlers.POST(post('{}', {'sec-fetch-site': 'cross-site'}))).status, 403);
  const switched = await handlers.POST(post('{}', {cookie: otherCookie}));
  assert.equal(switched.status, 409);
  assert.equal(await errorCode(switched), 'SCOPE_CONFLICT');
  assert.equal(opened, 0);
});

test('room comes exclusively from signed identity and server mapping, never query or JSON', async () => {
  const database = new DatabaseSync(':memory:');
  const repository = new SqliteSyncRepository(database);
  try {
    const handlers = createSyncHandlers(async () => repository);
    const response = await handlers.GET(new Request(`${origin}/demo/api/sync/state?roomId=other-test`, {headers: {cookie}}));
    const state = await response.json() as SyncIdentitySnapshot;
    assert.equal(state.roomId, 'mira-test');
    assert.equal(await repository.load('other-test'), null);
    const forged = await handlers.POST(post(JSON.stringify({
      roomId: 'other-test', commandId: crypto.randomUUID(), epoch: state.epoch, expectedRevision: state.revision, command: {type: 'reset'},
    })));
    assert.equal(forged.status, 400);
    assert.equal((await repository.load('mira-test'))?.revision, 0);
    const unassigned = `${DEMO_SESSION_COOKIE}=${await createDemoSession('unassigned')}`;
    assert.equal((await handlers.GET(new Request(`${origin}/demo/api/sync/state`, {headers: {cookie: unassigned}}))).status, 403);
  } finally { repository.close(); }
});

test('bounded JSON reader rejects wrong media type, malformed JSON and oversized streamed bodies', async () => {
  let opened = 0;
  const handlers = createSyncHandlers(async () => { opened++; throw new Error('must not open'); });
  assert.equal((await handlers.POST(post('{}', {'content-type': 'text/plain'}))).status, 415);
  assert.equal((await handlers.POST(post('{broken'))).status, 400);
  assert.equal((await handlers.POST(post('{}', {'content-length': '65537'}))).status, 413);
  // The actual body is bounded even when Content-Length lies or is absent.
  assert.equal((await handlers.POST(post(' '.repeat(65537), {'content-length': '10'}))).status, 413);
  assert.equal(opened, 0);
});

test('autonomous mode disables sync API without touching any database', async () => {
  process.env.NEXT_PUBLIC_MIRA_SYNC_MODE = 'local';
  try {
    const handlers = createSyncHandlers(async () => { throw new Error('must not open'); });
    const result = await handlers.GET(new Request(`${origin}/demo/api/sync/state`, {headers: {cookie}}));
    assert.equal(result.status, 404);
    assert.equal(await errorCode(result), 'SYNC_DISABLED');
  } finally { process.env.NEXT_PUBLIC_MIRA_SYNC_MODE = 'server'; }
});

test('storage failure fails closed and never leaks SQL, file paths or credentials', async () => {
  const handlers = createSyncHandlers(async () => { throw new Error('/private/data.sqlite password=secret SELECT * FROM sync_rooms'); });
  const response = await handlers.GET(new Request(`${origin}/demo/api/sync/state`, {headers: {cookie}}));
  assert.equal(response.status, 503);
  const body = await response.text();
  assert.match(body, /SYNC_UNAVAILABLE/);
  assert.doesNotMatch(body, /secret|private|SELECT/);
});
