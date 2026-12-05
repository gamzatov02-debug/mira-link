import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Miniflare } from "miniflare";
import { seed } from "../lib/domain/seed";
import { D1SyncRepository } from "../lib/sync/d1-repository";
import { SqliteSyncRepository } from "../lib/sync/sqlite-repository";
import { SYNC_SCHEMA_SQL, type Receipt, type Snapshot, type SyncRepository } from "../lib/sync/repository";

const migrationPath = "drizzle/0000_shared_demo_sync.sql";

interface Fixture {
  a: SyncRepository;
  b: SyncRepository;
  executeSql(sql: string): Promise<void>;
  close(): Promise<void>;
}

async function sqliteFixture(): Promise<Fixture> {
  const directory = await mkdtemp(join(tmpdir(), "mira-sync-sqlite-"));
  const file = join(directory, "sync.sqlite");
  const first = new DatabaseSync(file);
  first.exec(await readFile(migrationPath, "utf8"));
  const a = new SqliteSyncRepository(first);
  const b = new SqliteSyncRepository(new DatabaseSync(file));
  return {
    a, b,
    async executeSql(sql) { first.exec(sql); },
    async close() { a.close(); b.close(); await rm(directory, { recursive: true, force: true }); },
  };
}

async function d1Fixture(): Promise<Fixture> {
  const miniflare = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('sync tests'); } };",
    compatibilityDate: "2026-01-01",
    d1Databases: { DB: "mira-sync-test" },
  });
  const database = await miniflare.getD1Database("DB") as unknown as D1Database;
  const statements = (await readFile(migrationPath, "utf8")).split("--> statement-breakpoint").map(sql => sql.trim()).filter(Boolean);
  await database.batch(statements.map(sql => database.prepare(sql)));
  return {
    a: new D1SyncRepository(database),
    b: new D1SyncRepository(database),
    async executeSql(sql) { await database.prepare(sql).run(); },
    async close() { await miniflare.dispose(); },
  };
}

function initial(roomId = "room-a"): Snapshot {
  return { roomId, revision: 0, epoch: "epoch-initial", state: seed() };
}

function change(previous: Snapshot, commandId: string, principalId = "alice") {
  const next: Snapshot = {
    ...previous,
    revision: previous.revision + 1,
    state: { ...previous.state, revision: previous.state.revision + 1, simulator: { delay: previous.state.simulator.delay + 1, posError: false } },
  };
  const receipt: Receipt = {
    roomId: next.roomId,
    principalId,
    commandId,
    requestHash: `hash-${commandId}`,
    result: { commandId, accepted: true },
    revision: next.revision,
    epoch: next.epoch,
  };
  return { next, receipt };
}

for (const [backend, setup] of [["SQLite", sqliteFixture], ["D1", d1Fixture]] as const) {
  test(`${backend}: concurrent initialization preserves the winner and isolates rooms`, async t => {
    const fixture = await setup();
    t.after(() => fixture.close());
    const first = initial();
    const second = { ...initial(), epoch: "different-epoch" };
    const [a, b] = await Promise.all([fixture.a.initialize(first), fixture.b.initialize(second)]);
    assert.deepEqual(a, b);
    assert.ok([first.epoch, second.epoch].includes(a.epoch));
    assert.equal(await fixture.b.load("room-b"), null);
    const isolated = await fixture.b.initialize(initial("room-b"));
    assert.equal(isolated.revision, 0);
    assert.equal(isolated.roomId, "room-b");
  });

  test(`${backend}: two connections with a stale snapshot cannot lose a successful write`, async t => {
    const fixture = await setup();
    t.after(() => fixture.close());
    const previous = await fixture.a.initialize(initial());
    const first = change(previous, "first");
    const second = change(previous, "second");
    second.next.state.simulator.delay = 999;
    const outcomes = await Promise.all([
      fixture.a.commit(previous, first.next, first.receipt),
      fixture.b.commit(previous, second.next, second.receipt),
    ]);
    assert.equal(outcomes.filter(Boolean).length, 1);
    const winner = outcomes[0] ? first : second;
    const loser = outcomes[0] ? second : first;
    assert.deepEqual(await fixture.b.load(previous.roomId), winner.next);
    assert.deepEqual(await fixture.a.findReceipt(previous.roomId, "alice", winner.receipt.commandId), winner.receipt);
    assert.equal(await fixture.a.findReceipt(previous.roomId, "alice", loser.receipt.commandId), null);
    const retry = change(winner.next, loser.receipt.commandId);
    assert.equal(await fixture.b.commit(winner.next, retry.next, retry.receipt), true);
    assert.equal((await fixture.a.load(previous.roomId))?.revision, 2);
  });

  test(`${backend}: duplicate command receipts cannot authorize another update`, async t => {
    const fixture = await setup();
    t.after(() => fixture.close());
    const previous = await fixture.a.initialize(initial());
    const first = change(previous, "same-id");
    assert.deepEqual(await Promise.all([
      fixture.a.commit(previous, first.next, first.receipt),
      fixture.b.commit(previous, first.next, first.receipt),
    ]).then(results => results.sort()), [false, true]);
    // Even after the caller refreshes its revision, an old receipt cannot be
    // reused to authorize a different command under the same ID.
    const duplicate = change(first.next, "same-id");
    duplicate.receipt.requestHash = "different-payload";
    assert.equal(await fixture.b.commit(first.next, duplicate.next, duplicate.receipt), false);
    assert.deepEqual(await fixture.a.load(previous.roomId), first.next);
    assert.deepEqual(await fixture.b.findReceipt(previous.roomId, "alice", "same-id"), first.receipt);
  });

  test(`${backend}: receipt identity includes both the room and authenticated principal`, async t => {
    const fixture = await setup();
    t.after(() => fixture.close());
    const roomA = await fixture.a.initialize(initial("room-a"));
    const first = change(roomA, "same-id", "alice");
    assert.equal(await fixture.a.commit(roomA, first.next, first.receipt), true);
    assert.equal(await fixture.b.findReceipt("room-a", "bob", "same-id"), null);
    assert.equal(await fixture.b.findReceipt("room-b", "alice", "same-id"), null);
    const bob = change(first.next, "same-id", "bob");
    assert.equal(await fixture.b.commit(first.next, bob.next, bob.receipt), true);
    const roomB = await fixture.b.initialize(initial("room-b"));
    const otherRoom = change(roomB, "same-id", "alice");
    assert.equal(await fixture.b.commit(roomB, otherRoom.next, otherRoom.receipt), true);
    assert.deepEqual(await fixture.a.findReceipt("room-a", "alice", "same-id"), first.receipt);
    assert.deepEqual(await fixture.a.findReceipt("room-a", "bob", "same-id"), bob.receipt);
    assert.deepEqual(await fixture.a.findReceipt("room-b", "alice", "same-id"), otherRoom.receipt);
  });

  test(`${backend}: reset keeps the server revision increasing and rejects an old epoch`, async t => {
    const fixture = await setup();
    t.after(() => fixture.close());
    const previous = await fixture.a.initialize(initial());
    const changed = change(previous, "before-reset");
    assert.equal(await fixture.a.commit(previous, changed.next, changed.receipt), true);
    const reset = change(changed.next, "reset");
    reset.next.epoch = "epoch-after-reset";
    reset.next.state = seed();
    reset.receipt.epoch = reset.next.epoch;
    assert.equal(await fixture.a.commit(changed.next, reset.next, reset.receipt), true);
    const saved = await fixture.b.load(previous.roomId);
    assert.equal(saved?.revision, 2);
    assert.equal(saved?.state.revision, 0);
    assert.deepEqual(await fixture.a.findReceipt(previous.roomId, "alice", "before-reset"), changed.receipt);
    const stale = { ...reset.next, epoch: previous.epoch };
    const delayed = change(stale, "delayed");
    assert.equal(await fixture.b.commit(stale, delayed.next, delayed.receipt), false);
    assert.equal(await fixture.b.findReceipt(previous.roomId, "alice", "delayed"), null);
    assert.deepEqual(await fixture.a.load(previous.roomId), saved);
  });

  test(`${backend}: storage failures roll back both state and command receipts`, async t => {
    const fixture = await setup();
    t.after(() => fixture.close());
    const previous = await fixture.a.initialize(initial());
    const update = change(previous, "failed-state-write");
    // The receipt INSERT happens first. Failing the second statement must
    // roll it back, leaving no phantom successful command.
    await fixture.executeSql(`CREATE TRIGGER fail_sync_state BEFORE UPDATE ON sync_rooms BEGIN SELECT RAISE(ABORT, 'injected state failure'); END`);
    await assert.rejects(() => fixture.a.commit(previous, update.next, update.receipt));
    assert.deepEqual(await fixture.b.load(previous.roomId), previous);
    assert.equal(await fixture.b.findReceipt(previous.roomId, "alice", update.receipt.commandId), null);
    await fixture.executeSql("DROP TRIGGER fail_sync_state");
    await fixture.executeSql(`CREATE TRIGGER fail_sync_receipt BEFORE INSERT ON sync_command_receipts BEGIN SELECT RAISE(ABORT, 'injected receipt failure'); END`);
    await assert.rejects(() => fixture.a.commit(previous, update.next, update.receipt));
    assert.deepEqual(await fixture.b.load(previous.roomId), previous);
    assert.equal(await fixture.b.findReceipt(previous.roomId, "alice", update.receipt.commandId), null);
    await fixture.executeSql("DROP TRIGGER fail_sync_receipt");
    assert.equal(await fixture.b.commit(previous, update.next, update.receipt), true);
  });

  test(`${backend}: malformed commit identity cannot partially write a receipt`, async t => {
    const fixture = await setup();
    t.after(() => fixture.close());
    const previous = await fixture.a.initialize(initial());
    const update = change(previous, "wrong-room");
    await assert.rejects(() => fixture.a.commit(previous, { ...update.next, roomId: "room-b" }, update.receipt), /Invalid sync commit/);
    await assert.rejects(() => fixture.a.commit(previous, { ...update.next, revision: 0 }, update.receipt), /Invalid sync commit/);
    assert.deepEqual(await fixture.b.load(previous.roomId), previous);
    assert.equal(await fixture.b.findReceipt(previous.roomId, "alice", update.receipt.commandId), null);
  });
}

test("SQLite: closing every connection and reopening preserves snapshots and original results", async t => {
  const directory = await mkdtemp(join(tmpdir(), "mira-sync-reopen-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "durable.sqlite");
  const first = new SqliteSyncRepository(new DatabaseSync(file));
  const previous = await first.initialize(initial());
  const update = change(previous, "lost-response");
  update.receipt.result = { orderId: "order-42", guestId: "guest-4", nested: [null, "тест", 12] };
  assert.equal(await first.commit(previous, update.next, update.receipt), true);
  first.close();
  const reopened = new SqliteSyncRepository(new DatabaseSync(file));
  t.after(() => reopened.close());
  assert.deepEqual(await reopened.load(previous.roomId), update.next);
  assert.deepEqual(await reopened.findReceipt(previous.roomId, "alice", "lost-response"), update.receipt);
  assert.equal(await reopened.commit(previous, update.next, update.receipt), false);
});

test("SQLite: inline schema and migration both enforce JSON and server revision constraints", async t => {
  const database = new DatabaseSync(":memory:");
  t.after(() => database.close());
  for (const statement of SYNC_SCHEMA_SQL) database.exec(statement);
  assert.throws(() => database.prepare("INSERT INTO sync_rooms VALUES (?, ?, ?, ?)").run("room", -1, "epoch", "{}"));
  assert.throws(() => database.prepare("INSERT INTO sync_rooms VALUES (?, ?, ?, ?)").run("room", 0, "epoch", "not JSON"));
  assert.throws(() => database.prepare("INSERT INTO sync_rooms VALUES (?, ?, ?, ?)").run("room", 0, "", "{}"));
  database.prepare("INSERT INTO sync_rooms VALUES (?, ?, ?, ?)").run("room", 0, "epoch", "{}");
});
