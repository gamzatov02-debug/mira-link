import { sql } from "drizzle-orm";
import { check, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { State } from "../lib/domain/model";

/** One authoritative, versioned state per trusted demonstration room. */
export const syncRooms = sqliteTable("sync_rooms", {
  roomId: text("room_id").primaryKey(),
  revision: integer("revision").notNull(),
  epoch: text("epoch").notNull(),
  state: text("state_json", { mode: "json" }).$type<State>().notNull(),
}, table => [
  check("sync_rooms_revision_nonnegative", sql`${table.revision} >= 0`),
  check("sync_rooms_epoch_nonempty", sql`length(${table.epoch}) > 0`),
  check("sync_rooms_state_valid_json", sql`json_valid(${table.state})`),
]);

/** Receipts survive worker restarts and resets; do not prune without a retry policy. */
export const syncCommandReceipts = sqliteTable("sync_command_receipts", {
  roomId: text("room_id").notNull().references(() => syncRooms.roomId),
  principalId: text("principal_id").notNull(),
  commandId: text("command_id").notNull(),
  requestHash: text("request_hash").notNull(),
  result: text("result_json", { mode: "json" }).$type<unknown>().notNull(),
  revision: integer("revision").notNull(),
  epoch: text("epoch").notNull(),
  // An individual transaction owns this token. An old receipt cannot authorize
  // a new state update, even if a command ID is accidentally reused.
  commitToken: text("commit_token").notNull(),
}, table => [
  primaryKey({ columns: [table.roomId, table.principalId, table.commandId] }),
  check("sync_receipts_revision_positive", sql`${table.revision} > 0`),
  check("sync_receipts_result_valid_json", sql`json_valid(${table.result})`),
]);
