import {DEMO_SESSION_COOKIE, verifyDemoSession} from '../demo-auth/session';
import type {SyncRepository} from './repository';
import {SyncError} from './errors';
import {SyncService, type SyncPrincipal} from './service';

const MAX_BODY_BYTES = 64 * 1024;
const responseHeaders = {
  'Cache-Control': 'private, no-store, max-age=0',
  'Vary': 'Cookie, Origin',
  'X-Content-Type-Options': 'nosniff',
};

function modeEnabled() {
  const mode = process.env.NEXT_PUBLIC_MIRA_SYNC_MODE ?? 'local';
  if (mode === 'local' || mode === '') throw new SyncError(404, 'SYNC_DISABLED', 'Общий режим выключен.');
  if (mode !== 'server') throw new SyncError(503, 'SYNC_NOT_CONFIGURED', 'Некорректная настройка общего режима.');
}

function allowedOrigin(request: Request) {
  const configured = process.env.MIRA_SYNC_ALLOWED_ORIGIN;
  if (!configured && process.env.NODE_ENV === 'production') {
    throw new SyncError(503, 'SYNC_NOT_CONFIGURED', 'Адрес общей демонстрации не настроен.');
  }
  try {
    const value = new URL(configured || request.url);
    if (!['http:', 'https:'].includes(value.protocol) || (configured && configured !== value.origin)) throw new Error();
    return value.origin;
  } catch { throw new SyncError(503, 'SYNC_NOT_CONFIGURED', 'Адрес общей демонстрации не настроен.'); }
}

export async function authenticateSyncRequest(request: Request): Promise<SyncPrincipal> {
  modeEnabled();
  // All mutations require an explicit same-origin browser request. Proxy/Host
  // headers never decide the production allowlist; it is server configuration.
  const origin = request.headers.get('origin');
  const allowed = allowedOrigin(request);
  if ((request.method !== 'GET' && origin !== allowed) || (origin && origin !== allowed)
    || request.headers.get('sec-fetch-site') === 'cross-site') {
    throw new SyncError(403, 'ORIGIN_REJECTED', 'Запрос с другого сайта запрещён.');
  }
  const cookie = (request.headers.get('cookie') ?? '').split(';')
    .map(part => part.trim()).find(part => part.startsWith(`${DEMO_SESSION_COOKIE}=`))?.slice(DEMO_SESSION_COOKIE.length + 1);
  const session = await verifyDemoSession(cookie);
  if (!session) throw new SyncError(401, 'AUTH_REQUIRED', 'Войдите в закрытую демонстрацию.');

  let rooms: unknown;
  try { rooms = JSON.parse(process.env.MIRA_SYNC_ROOMS ?? '{}'); }
  catch { throw new SyncError(503, 'SYNC_NOT_CONFIGURED', 'Комнаты демонстрации не настроены.'); }
  if (!rooms || typeof rooms !== 'object' || Array.isArray(rooms)) {
    throw new SyncError(503, 'SYNC_NOT_CONFIGURED', 'Комнаты демонстрации не настроены.');
  }
  const roomId: unknown = Object.hasOwn(rooms, session.username) ? (rooms as Record<string, unknown>)[session.username] : undefined;
  if (typeof roomId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(roomId)) {
    throw new SyncError(403, 'ROOM_FORBIDDEN', 'Для этого пользователя не назначена общая комната.');
  }
  if (request.method !== 'GET' && request.headers.get('x-mira-sync-scope') !== `${roomId}:${session.username}`) {
    // This is a precondition, never an authorization source. A tab with an
    // ambiguous pending command must not send it under a newly changed cookie.
    throw new SyncError(409, 'SCOPE_CONFLICT', 'Пользователь или комната изменились. Обновите страницу перед новым действием.');
  }
  return {roomId, principalId: session.username};
}

async function readJson(request: Request) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new SyncError(415, 'JSON_REQUIRED', 'Команда должна быть передана в формате JSON.');
  }
  const declared = request.headers.get('content-length');
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > MAX_BODY_BYTES)) {
    throw new SyncError(413, 'REQUEST_TOO_LARGE', 'Команда слишком велика.');
  }
  const reader = request.body?.getReader();
  if (!reader) throw new SyncError(400, 'INVALID_JSON', 'Пустая команда.');
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const {value, done} = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new SyncError(413, 'REQUEST_TOO_LARGE', 'Команда слишком велика.');
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)); }
  catch { throw new SyncError(400, 'INVALID_JSON', 'Некорректный JSON команды.'); }
}

function errorResponse(error: unknown, principal?: SyncPrincipal) {
  if (error instanceof SyncError) {
    return Response.json({
      error: {code: error.code, message: error.message},
      ...(error.snapshot ? {snapshot: error.snapshot, principalId: principal?.principalId} : {}),
    }, {status: error.status, headers: responseHeaders});
  }
  // Never send stack traces, SQL, file paths, secrets or another room's state.
  console.error('[mira-sync] storage/request failure');
  return Response.json({error: {code: 'SYNC_UNAVAILABLE', message: 'Общее хранилище временно недоступно. Повторите отправку с тем же идентификатором.'}},
    {status: 503, headers: {...responseHeaders, 'Retry-After': '2'}});
}

export function createSyncHandlers(repository: () => Promise<SyncRepository>) {
  return {
    async GET(request: Request) {
      try {
        const principal = await authenticateSyncRequest(request);
        const state = await new SyncService(await repository()).read(principal);
        return Response.json(state, {headers: responseHeaders});
      } catch (error) { return errorResponse(error); }
    },
    async POST(request: Request) {
      let principal: SyncPrincipal | undefined;
      try {
        principal = await authenticateSyncRequest(request);
        const command = await readJson(request);
        const result = await new SyncService(await repository()).command(principal, command);
        return Response.json(result, {headers: responseHeaders});
      } catch (error) { return errorResponse(error, principal); }
    },
  };
}
