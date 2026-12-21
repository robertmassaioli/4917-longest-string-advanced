import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { SqliteLeaderboardProductStore } from "../../src/stores/leaderboard-product-store.ts";
import { SqliteWinnerReadStore } from "../../src/stores/winner-read-store.ts";

function setupOperationalSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE campaigns (campaign_id TEXT PRIMARY KEY, semantics_revision TEXT NOT NULL);
    CREATE TABLE jobs (job_id TEXT PRIMARY KEY, campaign_id TEXT NOT NULL, account_id TEXT NOT NULL,
      state TEXT NOT NULL, length INTEGER NOT NULL, start_id TEXT NOT NULL, end_id TEXT NOT NULL);
    CREATE TABLE submission_receipts (submission_id TEXT PRIMARY KEY, job_id TEXT NOT NULL UNIQUE, result_json TEXT NOT NULL,
      generation TEXT NOT NULL DEFAULT '1', content_hash TEXT NOT NULL DEFAULT 'hash', received_at_ms INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE accepted_submission_tombstones (submission_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, generation TEXT NOT NULL,
      content_hash TEXT NOT NULL, account_id TEXT NOT NULL, campaign_id TEXT NOT NULL, received_at_ms INTEGER NOT NULL);
    CREATE TABLE reported_intervals (job_id TEXT PRIMARY KEY, submission_id TEXT NOT NULL UNIQUE);
    CREATE TABLE submission_replay_claims (submission_id TEXT NOT NULL, replay_id TEXT NOT NULL, candidate_id TEXT NOT NULL, claimed_score TEXT NOT NULL);
    CREATE TABLE replay_jobs (replay_id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE outbox (outbox_id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload_json TEXT NOT NULL, dispatched_at_ms INTEGER);
    CREATE TABLE lease_requests (account_id TEXT NOT NULL, request_id TEXT NOT NULL, job_id TEXT NOT NULL);
    CREATE TABLE returned_jobs (job_id TEXT PRIMARY KEY);
    CREATE TABLE accounts (account_id TEXT PRIMARY KEY, robohash_id TEXT NOT NULL);
    CREATE TABLE contribution_aliases (account_id TEXT PRIMARY KEY, alias TEXT, opted_in INTEGER, deleted INTEGER);
    CREATE TABLE contribution_suppressed (identity_key TEXT PRIMARY KEY);
    INSERT INTO campaigns VALUES ('campaign-1', 'sem-v1');
  `);
}

function addSubmittedJob(db: Database.Database, state = "replayed", pendingIngestion = false, pendingReplay = false): void {
  db.prepare("INSERT INTO jobs VALUES ('job-1','campaign-1','acct-a','submitted',2,'16','32')").run();
  db.prepare("INSERT INTO submission_receipts (submission_id, job_id, result_json) VALUES ('submission-1','job-1','{}')").run();
  db.prepare("INSERT INTO reported_intervals VALUES ('job-1','submission-1')").run();
  db.prepare("INSERT INTO submission_replay_claims VALUES ('submission-1','replay-1','16','99')").run();
  db.prepare("INSERT INTO replay_jobs VALUES ('replay-1',?)").run(state);
  if (pendingIngestion) db.prepare("INSERT INTO outbox VALUES ('ingest:submission-1','ingest-submission','{\"submissionId\":\"submission-1\"}',NULL)").run();
  if (pendingReplay) db.prepare("INSERT INTO outbox VALUES ('replay:replay-1','replay-winner','{}',NULL)").run();
  db.prepare("INSERT INTO lease_requests VALUES ('acct-a','request-1','job-1')").run();
}

test("accepted projection retains the top 100 score batches, complete ties, and per-program contributors", async () => {
  const directory = await mkdtemp(join(tmpdir(), "p18-leaderboard-product-"));
  const path = join(directory, "test.sqlite");
  const db = new Database(path);
  setupOperationalSchema(db);
  addSubmittedJob(db);
  const products = new SqliteLeaderboardProductStore(db);
  const programs = Array.from({ length: 102 }, (_, index) => {
    const outputLength = index < 100 ? String(index + 1) : index === 100 ? "100" : "0";
    return { programLength: 2, outputLength, candidateId: String(16 + index), candidateRange: { startId: "16", endId: "1000" },
      contributors: [{ accountId: index === 100 ? "acct-b" : "acct-a", role: "primary" as const, assuranceLabel: "trusted" as const }] };
  });
  try {
    assert.equal(products.commitAcceptedRange({ decisionId: "decision-1", campaignId: "campaign-1", semanticsRevision: "sem-v1",
      acceptedJobIds: ["job-1"], programs, committedAtMs: 10 }), "committed");
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM leaderboard_score_batches").get()?.count, 100);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM leaderboard_programs").get()?.count, 101,
      "both programs tied at the 100th score survive, while the lower batch is pruned");
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM leaderboard_programs WHERE output_length='100'").get()?.count, 2);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM leaderboard_program_contributors WHERE contributor_account_id='acct-b'").get()?.count, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM jobs").get()?.count, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM submission_receipts").get()?.count, 0);
    assert.equal(db.prepare("SELECT submitted_units FROM account_campaign_progress WHERE account_id='acct-a' AND campaign_id='campaign-1'").get()?.submitted_units, 1,
      "campaign progress survives operational job deletion as an aggregate");
    assert.deepEqual(db.prepare(`SELECT account_id, output_length, candidate_id, contributors FROM account_personal_bests
      ORDER BY account_id`).all(), [
      { account_id: "acct-a", output_length: "100", candidate_id: "115", contributors: 1 },
      { account_id: "acct-b", output_length: "100", candidate_id: "116", contributors: 1 },
    ], "each contributor keeps its own best, which score pruning cannot remove");
    assert.equal(products.commitAcceptedRange({ decisionId: "decision-1", campaignId: "campaign-1", semanticsRevision: "sem-v1",
      acceptedJobIds: ["job-1"], programs, committedAtMs: 11 }), "already-committed");
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM leaderboard_programs").get()?.count, 101,
      "a retry neither duplicates product rows nor deletes a second time");
    assert.throws(() => products.commitAcceptedRange({ decisionId: "decision-1", campaignId: "campaign-1", semanticsRevision: "sem-v1",
      acceptedJobIds: ["job-1"], programs: [], committedAtMs: 12 }), /different product data/);
  } finally { db.close(); await rm(directory, { recursive: true, force: true }); }
});

test("cleanup stays blocked until ingestion, replay, and delivery dependencies are terminal", async () => {
  const directory = await mkdtemp(join(tmpdir(), "p18-leaderboard-gate-"));
  const path = join(directory, "test.sqlite");
  const db = new Database(path);
  setupOperationalSchema(db);
  const products = new SqliteLeaderboardProductStore(db);
  const commit = () => products.commitAcceptedRange({ decisionId: "decision-1", campaignId: "campaign-1", semanticsRevision: "sem-v1",
    acceptedJobIds: ["job-1"], programs: [], committedAtMs: 10 });
  try {
    addSubmittedJob(db, "queued");
    assert.throws(commit, /unfinished winner replay/);
    db.prepare("UPDATE replay_jobs SET state='replayed'").run();
    db.prepare("INSERT INTO outbox VALUES ('ingest:submission-1','ingest-submission','{\"submissionId\":\"submission-1\"}',NULL)").run();
    assert.throws(commit, /pending ingestion/);
    db.prepare("UPDATE outbox SET dispatched_at_ms=1 WHERE kind='ingest-submission'").run();
    db.prepare("INSERT INTO outbox VALUES ('replay:replay-1','replay-winner','{}',NULL)").run();
    assert.throws(commit, /undispatched replay task/);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM jobs").get()?.count, 1, "failed eligibility checks preserve operational evidence");
  } finally { db.close(); await rm(directory, { recursive: true, force: true }); }
});

test("winner reads continue from retained product rows after source jobs and receipts are deleted", async () => {
  const directory = await mkdtemp(join(tmpdir(), "p18-leaderboard-read-"));
  const path = join(directory, "test.sqlite");
  const db = new Database(path);
  setupOperationalSchema(db);
  addSubmittedJob(db);
  db.prepare("INSERT INTO accounts VALUES ('acct-a','00000000-0000-4000-8000-000000000001')").run();
  db.prepare("INSERT INTO contribution_aliases VALUES ('acct-a','Ada',1,0)").run();
  const products = new SqliteLeaderboardProductStore(db);
  const reads = new SqliteWinnerReadStore(path);
  try {
    products.commitAcceptedRange({ decisionId: "decision-1", campaignId: "campaign-1", semanticsRevision: "sem-v1", acceptedJobIds: ["job-1"],
      programs: [{ programLength: 2, outputLength: "99", candidateId: "16", candidateRange: { startId: "16", endId: "32" },
        contributors: [{ accountId: "acct-a", role: "primary", assuranceLabel: "trusted" }] }], committedAtMs: 10 });
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM jobs").get()?.count, 0);
    assert.deepEqual(reads.readAccount("acct-a"), [{ programLength: 2, program: "10", candidateId: "16", outputLength: "99",
      semanticsRevision: "sem-v1", candidateRange: { startId: "16", endId: "32" } }]);
    assert.equal(reads.readPublic([{ accountId: "acct-a", rank: 1 }])[0]?.alias, "Ada");
  } finally { reads.close(); db.close(); await rm(directory, { recursive: true, force: true }); }
});
