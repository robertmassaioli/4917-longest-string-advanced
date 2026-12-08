import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createLocalBackup, restoreLocalBackup, verifyLocalBackup } from "../../src/backup/backup.ts";
import { FileObjectStore } from "../../src/stores/file-object-store.ts";
import { LocalDomainService } from "../../src/server/local-service.ts";
import { CANDIDATE_RANGE_SIZE } from "../../../../shared/domain.ts";

interface Fixture { root: string; databasePath: string; objectDirectory: string; service: LocalDomainService }

async function fixture(context: TestContext): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "proposal18-backup-"));
  const databasePath = join(root, "source.sqlite");
  const objectDirectory = `${databasePath}.objects`;
  const service = new LocalDomainService(databasePath, { clock: () => 1_800_000_000_000, idFactory: () => "backup-id" });
  context.after(async () => { try { service.close(); } catch { /* already closed */ } await rm(root, { recursive: true, force: true }); });
  return { root, databasePath, objectDirectory, service };
}

function seed(service: LocalDomainService): void {
  service.createCampaign({ campaignId: "c1", length: 16, evaluator: { semanticsRevision: "sem-1", buildId: "build-1" } });
  service.createGuest("g1");
  service.createRun({ runId: "r1", guestId: "g1", campaignId: "c1", candidateAllowance: CANDIDATE_RANGE_SIZE.toString() });
  service.lease({ runId: "r1", requestId: "lease-1", requestedCandidates: CANDIDATE_RANGE_SIZE.toString(), leaseDurationMs: 60_000 });
}

function insertReplay(db: Database.Database, replayId: string, checkpoint: Buffer | null, checkpointRef: string | null, revision: number): void {
  db.prepare(`INSERT INTO replay_jobs (replay_id, semantics_revision, length, candidate_id, claimed_score, state,
    generation, attempts, checkpoint, checkpoint_ref_json, checkpoint_revision, next_attempt_at_ms, created_at_ms, updated_at_ms)
    VALUES (?, 'sem-1', 2, ?, '3', 'queued', 0, 2, ?, ?, ?, 0, 1, 2)`)
    .run(replayId, replayId, checkpoint, checkpointRef, revision);
}

function states(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    return {
      campaign: db.prepare("SELECT * FROM campaigns ORDER BY campaign_id").all(),
      run: db.prepare("SELECT * FROM runs ORDER BY run_id").all(),
      lifecycle: db.prepare("SELECT * FROM run_lifecycle ORDER BY run_id").all(),
      jobs: db.prepare("SELECT * FROM jobs ORDER BY job_id").all(),
      replays: db.prepare("SELECT * FROM replay_jobs ORDER BY replay_id").all(),
    };
  } finally { db.close(); }
}

test("backup includes WAL state, deduplicates object refs, preserves legacy BLOBs, and restores without runtime work", async context => {
  const f = await fixture(context);
  seed(f.service);
  const store = new FileObjectStore(f.objectDirectory);
  const checkpoint = Buffer.from("immutable checkpoint state");
  const ref = await store.put(checkpoint);
  const raw = new Database(f.databasePath);
  try {
    insertReplay(raw, "replay-a", null, JSON.stringify(ref), 4);
    insertReplay(raw, "replay-b", null, JSON.stringify(ref), 7);
    insertReplay(raw, "legacy", Buffer.from([0, 1, 2, 255]), null, 9);
  } finally { raw.close(); }
  assert.ok((await stat(`${f.databasePath}-wal`)).size > 0, "committed records are present in WAL before the backup");
  const before = states(f.databasePath);
  const destination = join(f.root, "backup");
  await createLocalBackup({ databasePath: f.databasePath, objectDirectory: f.objectDirectory, destination });
  const verified = await verifyLocalBackup({ directory: destination });
  assert.equal(verified.objectCount, 1);
  const manifest = JSON.parse(await readFile(join(destination, "manifest.json"), "utf8"));
  assert.equal(manifest.excluded.includes("runtime binaries"), true);
  assert.equal(manifest.evaluators[0].semanticsRevision, "sem-1");

  const restored = await restoreLocalBackup({ directory: destination, destination: join(f.root, "restored") });
  assert.deepEqual(states(restored.databasePath), before);
  assert.deepEqual(Buffer.from(await new FileObjectStore(restored.objectDirectory).read(ref)), checkpoint);
  f.service.close();
  const reopened = new LocalDomainService(restored.databasePath, { clock: () => 1_800_000_000_000 });
  assert.equal(reopened.getRun("r1")?.allocatedCandidates, CANDIDATE_RANGE_SIZE.toString());
  reopened.close();
  const after = states(restored.databasePath);
  assert.deepEqual(after, before, "reopening does not allocate candidates or advance replay computation");
  assert.deepEqual(after.replays.find((row: any) => row.replay_id === "legacy")?.checkpoint, Buffer.from([0, 1, 2, 255]));
});

test("missing, truncated, or tampered referenced objects reject backups and verification", async context => {
  const f = await fixture(context);
  seed(f.service);
  const ref = await new FileObjectStore(f.objectDirectory).put(Buffer.from("referenced"));
  const db = new Database(f.databasePath);
  try { insertReplay(db, "one", null, JSON.stringify(ref), 1); } finally { db.close(); }

  const target = join(f.root, "missing-backup");
  const sourceBeforeFailure = states(f.databasePath);
  await rm(join(f.objectDirectory, ref.sha256.slice(0, 2), ref.sha256));
  await assert.rejects(createLocalBackup({ databasePath: f.databasePath, objectDirectory: f.objectDirectory, destination: target }));
  await assert.rejects(readFile(join(target, "manifest.json")));
  assert.deepEqual(states(f.databasePath), sourceBeforeFailure, "failed backup leaves source state untouched");

  const refAgain = await new FileObjectStore(f.objectDirectory).put(Buffer.from("referenced"));
  const backup = join(f.root, "tamper-backup");
  await createLocalBackup({ databasePath: f.databasePath, objectDirectory: f.objectDirectory, destination: backup });
  const objectPath = join(backup, "objects", refAgain.sha256.slice(0, 2), refAgain.sha256);
  await writeFile(objectPath, "truncated");
  await assert.rejects(verifyLocalBackup({ directory: backup }), /length does not match/);
});

test("backup refuses existing destinations and unknown format/schema versions", async context => {
  const f = await fixture(context);
  seed(f.service);
  const backup = join(f.root, "backup");
  await mkdir(backup);
  await assert.rejects(createLocalBackup({ databasePath: f.databasePath, objectDirectory: f.objectDirectory, destination: backup }), /already exists/);
  await rm(backup, { recursive: true });
  await createLocalBackup({ databasePath: f.databasePath, objectDirectory: f.objectDirectory, destination: backup });
  const existingRestore = join(f.root, "existing-restore");
  await mkdir(existingRestore);
  await assert.rejects(restoreLocalBackup({ directory: backup, destination: existingRestore }), /already exists/);
  const manifestPath = join(backup, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.format = "future-format";
  await writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(verifyLocalBackup({ directory: backup }), /unknown backup format/);
  manifest.format = "p18-local-backup";
  manifest.formatVersion = 999;
  await writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(verifyLocalBackup({ directory: backup }), /unknown backup or schema version/);
  manifest.formatVersion = 1;
  manifest.schemaVersion = 999;
  await writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(verifyLocalBackup({ directory: backup }), /unknown backup or schema version/);
});

test("object references are enumerated in bounded pages", async context => {
  const f = await fixture(context);
  seed(f.service);
  const store = new FileObjectStore(f.objectDirectory);
  const db = new Database(f.databasePath);
  try {
    for (let index = 0; index < 130; index += 1) {
      const bytes = Buffer.from(`checkpoint-${index}`);
      const ref = await store.put(bytes);
      insertReplay(db, `replay-${index.toString().padStart(3, "0")}`, null, JSON.stringify(ref), index);
    }
  } finally { db.close(); }
  const backup = join(f.root, "paged-backup");
  await createLocalBackup({ databasePath: f.databasePath, objectDirectory: f.objectDirectory, destination: backup });
  assert.equal((await verifyLocalBackup({ directory: backup })).objectCount, 130);
});

test("oversized unterminated object index lines reject in verify and restore", async context => {
  const f = await fixture(context);
  seed(f.service);
  const backup = join(f.root, "oversized-index-backup");
  await createLocalBackup({ databasePath: f.databasePath, objectDirectory: f.objectDirectory, destination: backup });
  const oversizedIndex = Buffer.from("x".repeat(20_000));
  await writeFile(join(backup, "objects.ndjson"), oversizedIndex);
  const manifestPath = join(backup, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.objectIndex.sha256 = createHash("sha256").update(oversizedIndex).digest("hex");
  manifest.objectIndex.size = oversizedIndex.length;
  await writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(verifyLocalBackup({ directory: backup }), /object index line exceeds maximum length/);
  await assert.rejects(restoreLocalBackup({ directory: backup, destination: join(f.root, "oversized-restore") }), /object index line exceeds maximum length/);
});
