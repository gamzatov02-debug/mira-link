import type {SyncRepository} from './repository';
import {D1SyncRepository} from './d1-repository';
import {SqliteSyncRepository} from './sqlite-repository';
import {SyncError} from './errors';

let sqlite: {path: string; repository: Promise<SyncRepository>} | undefined;

/** No database is loaded or created in the default, autonomous mode. */
export async function getSyncRepository(): Promise<SyncRepository> {
  if (process.env.MIRA_SYNC_DRIVER === 'd1') {
    // Webpack must not try to resolve a Workers-only module in the Node build.
    // Vite/Cloudflare resolves the literal import for the Workers build.
    const {env} = await import(/* webpackIgnore: true */ 'cloudflare:workers');
    if (!env.DB) throw new Error('D1 binding DB is unavailable');
    return new D1SyncRepository(env.DB);
  }
  if (process.env.MIRA_SYNC_DRIVER === 'sqlite') {
    const path = process.env.MIRA_SYNC_SQLITE_PATH ?? '';
    if (!/^(\/|[A-Za-z]:[\\/])/u.test(path) || path.includes('\0')) {
      throw new Error('MIRA_SYNC_SQLITE_PATH must be an absolute persistent path');
    }
    if (sqlite && sqlite.path !== path) throw new Error('Restart the server after changing the SQLite path');
    if (!sqlite) {
      // Share the opening promise as well as the connection: concurrent first
      // requests must not each open a connection and lose one of the handles.
      const repository = (async () => {
        // This branch is Node-only. Keep node:sqlite out of the Workers bundle.
        const moduleName = 'node:sqlite';
        const {DatabaseSync} = await import(/* webpackIgnore: true */ /* @vite-ignore */ moduleName) as typeof import('node:sqlite');
        const database = new DatabaseSync(path);
        try { return new SqliteSyncRepository(database); }
        catch (error) { database.close(); throw error; }
      })();
      sqlite = {path, repository};
    }
    const opening = sqlite.repository;
    try { return await opening; }
    catch (error) { if (sqlite?.repository === opening) sqlite = undefined; throw error; }
  }
  throw new SyncError(503, 'SYNC_NOT_CONFIGURED', 'Общее хранилище не настроено. Обратитесь к администратору демонстрации.');
}
