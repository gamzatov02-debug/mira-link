import type { State } from "../domain/model";

/** The server revision never resets, even when State.revision does. */
export interface Snapshot {
  roomId: string;
  revision: number;
  epoch: string;
  state: State;
}

export interface Receipt {
  roomId: string;
  principalId: string;
  commandId: string;
  requestHash: string;
  result: unknown;
  revision: number;
  epoch: string;
}

export interface SyncRepository {
  load(roomId: string): Promise<Snapshot | null>;
  /** Concurrent initialization returns the winning stored snapshot. */
  initialize(snapshot: Snapshot): Promise<Snapshot>;
  findReceipt(roomId: string, principalId: string, commandId: string): Promise<Receipt | null>;
  /** The state and receipt commit together, or neither of them changes. */
  commit(previous: Snapshot, next: Snapshot, receipt: Receipt): Promise<boolean>;
}

// Kept inline so both Node and Cloudflare use the same schema without reading
// files at request time. drizzle/0000_shared_demo_sync.sql is the deploy migration.
export const SYNC_SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS sync_rooms (
    room_id TEXT PRIMARY KEY NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    epoch TEXT NOT NULL CHECK (length(epoch) > 0),
    state_json TEXT NOT NULL CHECK (json_valid(state_json))
  )`,
  `CREATE TABLE IF NOT EXISTS sync_command_receipts (
    room_id TEXT NOT NULL REFERENCES sync_rooms(room_id),
    principal_id TEXT NOT NULL,
    command_id TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    result_json TEXT NOT NULL CHECK (json_valid(result_json)),
    revision INTEGER NOT NULL CHECK (revision > 0),
    epoch TEXT NOT NULL,
    commit_token TEXT NOT NULL,
    PRIMARY KEY (room_id, principal_id, command_id)
  )`,
] as const;

export const INITIALIZE_ROOM_SQL = `
  INSERT INTO sync_rooms (room_id, revision, epoch, state_json) VALUES (?, ?, ?, ?)
  ON CONFLICT (room_id) DO NOTHING`;
export const LOAD_ROOM_SQL = `
  SELECT room_id, revision, epoch, state_json FROM sync_rooms WHERE room_id = ?`;
export const FIND_RECEIPT_SQL = `
  SELECT room_id, principal_id, command_id, request_hash, result_json, revision, epoch
  FROM sync_command_receipts WHERE room_id = ? AND principal_id = ? AND command_id = ?`;

// A stale command inserts no receipt. The unique transaction token additionally
// makes a duplicate command a no-op, independently of its request hash.
export const INSERT_RECEIPT_SQL = `
  INSERT INTO sync_command_receipts
    (room_id, principal_id, command_id, request_hash, result_json, revision, epoch, commit_token)
  SELECT ?, ?, ?, ?, ?, ?, ?, ? FROM sync_rooms
  WHERE room_id = ? AND revision = ? AND epoch = ?
  ON CONFLICT (room_id, principal_id, command_id) DO NOTHING`;
export const UPDATE_ROOM_SQL = `
  UPDATE sync_rooms SET revision = ?, epoch = ?, state_json = ?
  WHERE room_id = ? AND revision = ? AND epoch = ?
  AND EXISTS (
    SELECT 1 FROM sync_command_receipts
    WHERE room_id = ? AND principal_id = ? AND command_id = ? AND commit_token = ?
  )`;

export type SnapshotRow = {
  room_id: string;
  revision: number;
  epoch: string;
  state_json: string;
};
export type ReceiptRow = {
  room_id: string;
  principal_id: string;
  command_id: string;
  request_hash: string;
  result_json: string;
  revision: number;
  epoch: string;
};

export function decodeSnapshot(row: SnapshotRow): Snapshot {
  return { roomId: row.room_id, revision: row.revision, epoch: row.epoch, state: JSON.parse(row.state_json) as State };
}

export function decodeReceipt(row: ReceiptRow): Receipt {
  return {
    roomId: row.room_id,
    principalId: row.principal_id,
    commandId: row.command_id,
    requestHash: row.request_hash,
    result: JSON.parse(row.result_json) as unknown,
    revision: row.revision,
    epoch: row.epoch,
  };
}

function encodeJson(value: unknown): string {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("Sync repository values must be JSON serializable.");
  return encoded;
}

function validateSnapshot(snapshot: Snapshot) {
  if (!snapshot.roomId || !snapshot.epoch || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0) {
    throw new Error("Invalid sync snapshot identity or revision.");
  }
}

export function initializeBindings(snapshot: Snapshot): (string | number)[] {
  validateSnapshot(snapshot);
  return [snapshot.roomId, snapshot.revision, snapshot.epoch, encodeJson(snapshot.state)];
}

export function commitBindings(previous: Snapshot, next: Snapshot, receipt: Receipt) {
  validateSnapshot(previous);
  validateSnapshot(next);
  if (
    next.roomId !== previous.roomId || receipt.roomId !== next.roomId ||
    next.revision !== previous.revision + 1 || receipt.revision !== next.revision ||
    receipt.epoch !== next.epoch || !receipt.principalId || !receipt.commandId || !receipt.requestHash
  ) throw new Error("Invalid sync commit scope, receipt, or monotonic revision.");
  const token = crypto.randomUUID();
  const insert: (string | number)[] = [
    receipt.roomId, receipt.principalId, receipt.commandId, receipt.requestHash,
    encodeJson(receipt.result), receipt.revision, receipt.epoch, token,
    previous.roomId, previous.revision, previous.epoch,
  ];
  const update: (string | number)[] = [
    next.revision, next.epoch, encodeJson(next.state),
    previous.roomId, previous.revision, previous.epoch,
    receipt.roomId, receipt.principalId, receipt.commandId, token,
  ];
  return { insert, update };
}
