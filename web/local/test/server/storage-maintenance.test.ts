import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { HOUR_MS, MINUTE_MS, StorageMaintenance, checkpointWal, ensureIncrementalAutoVacuum, incrementalVacuum } from "../../src/server/storage-maintenance.ts";
import { LocalDomainService } from "../../src/server/local-service.ts";

function temporary(t: { after(fn: () => void): void }) {
  const directory = mkdtempSync(join(tmpdir(), "p046-storage-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, "db.sqlite");
}

function fill(db: Database.Database, rows: number) {
  db.exec("CREATE TABLE IF NOT EXISTS filler (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
  const insert = db.prepare("INSERT INTO filler (body) VALUES (?)");
  db.transaction(() => { for (let i = 0; i < rows; i++) insert.run("x".repeat(1000)); })();
}

test("an existing WAL database is switched to incremental auto-vacuum once, keeping its data", t => {
  const path = temporary(t);
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  fill(db, 500);
  assert.equal(db.pragma("auto_vacuum", { simple: true }), 0);
  db.close();
  assert.equal(ensureIncrementalAutoVacuum(path), "converted");
  assert.equal(ensureIncrementalAutoVacuum(path), "already-incremental");
  const reopened = new Database(path);
  assert.equal(reopened.pragma("auto_vacuum", { simple: true }), 2);
  assert.equal((reopened.prepare("SELECT COUNT(*) AS count FROM filler").get() as { count: number }).count, 500);
  assert.equal(reopened.pragma("journal_mode", { simple: true }), "wal");
  reopened.close();
});

test("incremental vacuum returns at most a quarter of the free pages per run, and the file shrinks", t => {
  const path = temporary(t);
  ensureIncrementalAutoVacuum(path);
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  fill(db, 4000);
  db.exec("DELETE FROM filler");
  checkpointWal(db);
  const before = statSync(path).size;
  const free = db.pragma("freelist_count", { simple: true }) as number;
  assert.ok(free > 900, `deleting rows should leave free pages (got ${free})`);
  const run = incrementalVacuum(db);
  assert.equal(run.freePagesBefore, free);
  assert.equal(run.pagesFreed, Math.ceil(free / 4));
  checkpointWal(db);
  assert.ok(statSync(path).size < before, "the database file is smaller after a vacuum run and checkpoint");
  db.close();
});

test("tasks run on their own cadence, record their runs, and one failure does not stop the others", t => {
  const db = new Database(temporary(t));
  const now = { value: 0 };
  const maintenance = new StorageMaintenance(db, { clock: () => now.value });
  const calls: string[] = [];
  maintenance.register({ name: "every-minute", intervalMs: MINUTE_MS, run: () => { calls.push("minute"); return { rows: 3 }; } });
  maintenance.register({ name: "broken", intervalMs: MINUTE_MS, run: () => { throw new Error("disk on fire"); } });
  maintenance.register({ name: "hourly", intervalMs: HOUR_MS, run: () => { calls.push("hour"); return {}; } });
  assert.throws(() => maintenance.register({ name: "hourly", intervalMs: HOUR_MS, run: () => ({}) }), /already registered/);
  assert.equal(db.pragma("journal_size_limit", { simple: true }), 64 * 1024 * 1024);

  assert.deepEqual(maintenance.tick().map(run => [run.task, run.error ?? null]),
    [["every-minute", null], ["broken", "disk on fire"], ["hourly", null]]);
  now.value = 30_000;
  assert.deepEqual(maintenance.tick(), [], "nothing is due within the minute");
  now.value = MINUTE_MS;
  assert.deepEqual(maintenance.tick().map(run => run.task), ["every-minute", "broken"]);
  now.value = HOUR_MS;
  assert.deepEqual(maintenance.tick().map(run => run.task), ["every-minute", "broken", "hourly"]);
  assert.deepEqual(calls, ["minute", "hour", "minute", "minute", "hour"]);
  assert.deepEqual(maintenance.runs().find(run => run.task === "every-minute")?.result, { rows: 3 });

  // The cadence is stored, so a restart does not rerun everything at once.
  const restarted = new StorageMaintenance(db, { clock: () => now.value + 1 });
  restarted.register({ name: "hourly", intervalMs: HOUR_MS, run: () => { calls.push("hour"); return {}; } });
  assert.deepEqual(restarted.tick(), []);
  db.close();
});

test("the domain service checkpoints every five minutes, vacuums hourly and expires records every minute", t => {
  const now = { value: 1_800_000_000_000 };
  const service = new LocalDomainService(temporary(t), { clock: () => now.value });
  t.after(() => service.close());
  const all = ["wal-checkpoint", "incremental-vacuum", "range-compaction", "expired-records", "storage-limits", "storage-report", "replay-checkpoint-objects"];
  assert.deepEqual(service.runStorageMaintenance().map(run => run.task), all);
  now.value += 5 * MINUTE_MS;
  assert.deepEqual(service.runStorageMaintenance().map(run => run.task), ["wal-checkpoint", "range-compaction", "expired-records", "storage-limits"]);
  now.value += HOUR_MS;
  assert.deepEqual(service.runStorageMaintenance().map(run => run.task), all);
  assert.ok(service.storageMaintenanceRuns().every(run => run.error === undefined));
});
