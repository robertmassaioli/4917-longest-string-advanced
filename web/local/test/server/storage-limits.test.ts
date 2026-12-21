import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { STORAGE_STOP_BYTES, computeStorageStatus, tableReport } from "../../src/server/storage-limits.ts";
import { LocalDomainService } from "../../src/server/local-service.ts";

const GB = 1024 ** 3;

function scratch(t: { after(fn: () => void): void }) {
  const directory = mkdtempSync(join(tmpdir(), "p046-limits-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function status(t: { after(fn: () => void): void }, options: { databaseBytes?: number; free?: number; live?: number; review?: number } = {}) {
  const directory = scratch(t), path = join(directory, "db.sqlite");
  const db = new Database(":memory:");
  db.exec("CREATE TABLE validation_ranges (range_id TEXT PRIMARY KEY, state TEXT, ingestion_complete INTEGER, cleanup_eligible_at INTEGER)");
  for (let i = 0; i < (options.review ?? 0); i++) db.prepare("INSERT INTO validation_ranges VALUES (?, 'needs_review', 0, NULL)").run(`r-${i}`);
  db.prepare("INSERT INTO validation_ranges VALUES ('done', 'accepted', 1, 0)").run();
  writeFileSync(path, "");
  truncateSync(path, Math.round(options.databaseBytes ?? 0)); // A sparse file: its size without its bytes.
  return computeStorageStatus({ db, databasePath: path, liveRanges: options.live ?? 0, maxRangesInProgress: 1000,
    settledRangeGraceMs: 3_600_000, nowMs: 10 * 3_600_000, disk: () => ({ freeBytes: (options.free ?? 0.5) * 100 * GB, totalBytes: 100 * GB }) });
}

test("storage within its limits has no warnings and keeps handing out ranges", t => {
  const result = status(t, { databaseBytes: 100 * 1024 ** 2 });
  assert.deepEqual(result.warnings, []);
  assert.equal(result.leasingStoppedReason, null);
  assert.equal(result.compactionBacklog, 1);
});

test("warnings start at 75% of the budget, of free disk headroom and of the cap", t => {
  assert.match(status(t, { databaseBytes: 0.8 * GB }).warnings.join(" "), /80% of its 1,024 MB budget/);
  assert.match(status(t, { free: 0.12 }).warnings.join(" "), /12% of the disk is free/);
  assert.match(status(t, { live: 800 }).warnings.join(" "), /800 of 1,000 ranges in progress/);
  assert.match(status(t, { review: 11 }).warnings.join(" "), /11 ranges are waiting for an administrator/);
  assert.deepEqual(status(t, { review: 10 }).warnings, [], "1% of the cap is still fine");
});

test("new ranges stop at 2 GB, below 10% free disk, or at the cap", t => {
  assert.match(status(t, { databaseBytes: STORAGE_STOP_BYTES }).leasingStoppedReason ?? "", /stop limit/);
  assert.match(status(t, { free: 0.05 }).leasingStoppedReason ?? "", /5% of the disk is free, below the 10% limit/);
  assert.match(status(t, { live: 1000 }).leasingStoppedReason ?? "", /configured cap/);
});

test("low disk pauses new ranges but checks of ranges already handed out continue, and admins see why", t => {
  const directory = scratch(t);
  const disk = { free: 50 };
  const service = new LocalDomainService(join(directory, "campaign.sqlite"), { clock: () => 1_800_000_000_000,
    diskProbe: () => ({ freeBytes: disk.free * GB, totalBytes: 100 * GB }) });
  t.after(() => service.close());
  service.createCampaign({ campaignId: "camp", length: 16, evaluator: { semanticsRevision: "sem", buildId: "build" } });
  assert.equal(service.requestCandidateRanges({ accountId: "alice", campaignId: "camp", requestId: "a", requestedRanges: 1 }).status, "leased");
  disk.free = 5;
  service.storageStatus(true);
  assert.equal(service.requestCandidateRanges({ accountId: "bob", campaignId: "camp", requestId: "b", requestedRanges: 1 }).status, "leased",
    "the replay check of alice's range is existing work and is still handed out");
  assert.deepEqual(service.requestCandidateRanges({ accountId: "carol", campaignId: "camp", requestId: "c", requestedRanges: 1 }),
    { status: "waiting", reason: "reservation-limit" }, "with no queued work left, a new range is refused");
  service.runStorageMaintenance();
  const overview = service.storageOverview();
  assert.match(overview.status.leasingStoppedReason ?? "", /disk is free/);
  assert.ok(overview.tasks.some(task => task.task === "storage-limits"));
  assert.ok(overview.tables.some(table => table.table === "validation_ranges" && table.rows === 1), "the hourly table report is shown");
  assert.ok(overview.tablesObservedAt);
});

test("the table report counts bytes and rows per table, indexes included", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT); CREATE INDEX t_body ON t(body);");
  db.transaction(() => { for (let i = 0; i < 500; i++) db.prepare("INSERT INTO t (body) VALUES (?)").run("x".repeat(200)); })();
  const [row] = tableReport(db);
  assert.equal(row?.table, "t");
  assert.equal(row?.rows, 500);
  assert.ok((row?.bytes ?? 0) > 200 * 500 * 2 * 0.9, "table and index pages are both counted");
});
