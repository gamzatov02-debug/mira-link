import { spawnSync } from 'node:child_process';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Every run owns a new database and test-only credentials. Never point E2E at a
// deployed restaurant or reuse an already-running server.
const directory = mkdtempSync(join(tmpdir(), 'mira-sync-e2e-'));
const password = 'mira-sync-e2e-password-only';
const salt = randomBytes(16);
const iterations = 100_000;
const hash = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
const credential = `pbkdf2-sha256$${iterations}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
const users = Object.fromEntries(['guest', 'waiter', 'admin', 'other'].map(user => [user, credential]));
const rooms = { guest: 'e2e-mira', waiter: 'e2e-mira', admin: 'e2e-mira', other: 'e2e-other' };

try {
  const result = spawnSync(process.execPath, [
    'node_modules/@playwright/test/cli.js', 'test', '--config=playwright.sync.config.ts', ...process.argv.slice(2),
  ], {
    stdio: 'inherit',
    env: {
      ...process.env,
      NEXT_PUBLIC_MIRA_SYNC_MODE: 'server',
      MIRA_SYNC_DRIVER: 'sqlite',
      MIRA_SYNC_SQLITE_PATH: join(directory, 'sync.sqlite'),
      MIRA_SYNC_ROOMS: JSON.stringify(rooms),
      MIRA_SYNC_ALLOWED_ORIGIN: 'http://127.0.0.1:5181',
      DEMO_AUTH_USERS: JSON.stringify(users),
      DEMO_AUTH_SESSION_SECRET: randomBytes(32).toString('hex'),
      DEMO_AUTH_PUBLIC_ORIGIN: 'http://127.0.0.1:5181',
      PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? '.test-runtime/browsers',
      NEXT_TELEMETRY_DISABLED: '1',
    },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(directory, { recursive: true, force: true });
}
