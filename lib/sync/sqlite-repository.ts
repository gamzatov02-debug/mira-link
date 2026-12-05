import type { DatabaseSync } from "node:sqlite";
import {
  commitBindings, decodeReceipt, decodeSnapshot, FIND_RECEIPT_SQL, INITIALIZE_ROOM_SQL,
  initializeBindings, INSERT_RECEIPT_SQL, LOAD_ROOM_SQL, SYNC_SCHEMA_SQL, UPDATE_ROOM_SQL,
  type Receipt, type ReceiptRow, type Snapshot, type SnapshotRow, type SyncRepository,
} from "./repository";

/**
 * Node-only storage, with the DatabaseSync constructor supplied by the host.
 * Keeping its runtime import out of this module also preserves Cloudflare builds.
 * The host must place the file on a persistent volume; /tmp is not durable.
 */
export class SqliteSyncRepository implements SyncRepository {
  constructor(private readonly database: DatabaseSync) {
    database.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
    for (const statement of SYNC_SCHEMA_SQL) database.exec(statement);
  }

  async load(roomId: string): Promise<Snapshot | null> {
    const row = this.database.prepare(LOAD_ROOM_SQL).get(roomId) as SnapshotRow | undefined;
    return row ? decodeSnapshot(row) : null;
  }

  async initialize(snapshot: Snapshot): Promise<Snapshot> {
    this.database.prepare(INITIALIZE_ROOM_SQL).run(...initializeBindings(snapshot));
    const saved = await this.load(snapshot.roomId);
    if (!saved) throw new Error("Sync room was not initialized.");
    return saved;
  }

  async findReceipt(roomId: string, principalId: string, commandId: string): Promise<Receipt | null> {
    const row = this.database.prepare(FIND_RECEIPT_SQL).get(roomId, principalId, commandId) as ReceiptRow | undefined;
    return row ? decodeReceipt(row) : null;
  }

  async commit(previous: Snapshot, next: Snapshot, receipt: Receipt): Promise<boolean> {
    const bindings = commitBindings(previous, next, receipt);
    // The transaction spans both writes. A process-local Promise queue would
    // not protect two Node processes connected to the same database file.
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const inserted = this.database.prepare(INSERT_RECEIPT_SQL).run(...bindings.insert);
      if (Number(inserted.changes) !== 1) {
        this.database.exec("ROLLBACK");
        return false;
      }
      const updated = this.database.prepare(UPDATE_ROOM_SQL).run(...bindings.update);
      if (Number(updated.changes) !== 1) {
        this.database.exec("ROLLBACK");
        return false;
      }
      this.database.exec("COMMIT");
      return true;
    } catch (error) {
      // Preserve the original storage error if SQLite already rolled back.
      try { this.database.exec("ROLLBACK"); } catch { /* No active transaction. */ }
      throw error;
    }
  }

  /** Closes the connection supplied to this repository. */
  close() { this.database.close(); }
}
