import {
  commitBindings, decodeReceipt, decodeSnapshot, FIND_RECEIPT_SQL, INITIALIZE_ROOM_SQL,
  initializeBindings, INSERT_RECEIPT_SQL, LOAD_ROOM_SQL, UPDATE_ROOM_SQL,
  type Receipt, type ReceiptRow, type Snapshot, type SnapshotRow, type SyncRepository,
} from "./repository";

/** D1 is injected; this module has no cloudflare:workers runtime import. */
export class D1SyncRepository implements SyncRepository {
  constructor(private readonly database: D1Database | D1DatabaseSession) {}

  private session(): D1DatabaseSession {
    // Each operation starts at the primary when a raw binding is supplied,
    // avoiding replica lag when polling changes made by another device/worker.
    return "withSession" in this.database ? this.database.withSession("first-primary") : this.database;
  }

  async load(roomId: string): Promise<Snapshot | null> {
    const row = await this.session().prepare(LOAD_ROOM_SQL).bind(roomId).first<SnapshotRow>();
    return row ? decodeSnapshot(row) : null;
  }

  async initialize(snapshot: Snapshot): Promise<Snapshot> {
    const session = this.session();
    const result = await session.batch<SnapshotRow>([
      session.prepare(INITIALIZE_ROOM_SQL).bind(...initializeBindings(snapshot)),
      session.prepare(LOAD_ROOM_SQL).bind(snapshot.roomId),
    ]);
    const row = result[1]?.results[0];
    if (!row) throw new Error("Sync room was not initialized.");
    return decodeSnapshot(row);
  }

  async findReceipt(roomId: string, principalId: string, commandId: string): Promise<Receipt | null> {
    const row = await this.session().prepare(FIND_RECEIPT_SQL).bind(roomId, principalId, commandId).first<ReceiptRow>();
    return row ? decodeReceipt(row) : null;
  }

  async commit(previous: Snapshot, next: Snapshot, receipt: Receipt): Promise<boolean> {
    const bindings = commitBindings(previous, next, receipt);
    const session = this.session();
    // D1 batch is one transaction. A zero-row conditional INSERT also guards
    // the UPDATE through the unique commit token, so CAS conflicts create
    // neither a state change nor an orphan receipt. Storage failures roll back.
    const result = await session.batch([
      session.prepare(INSERT_RECEIPT_SQL).bind(...bindings.insert),
      session.prepare(UPDATE_ROOM_SQL).bind(...bindings.update),
    ]);
    const inserted = result[0]?.meta.changes;
    const updated = result[1]?.meta.changes;
    if (inserted === 0 && updated === 0) return false;
    if (inserted !== 1 || updated !== 1) throw new Error("Inconsistent atomic sync commit result.");
    return true;
  }
}
