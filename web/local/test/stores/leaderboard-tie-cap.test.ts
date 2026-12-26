import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { LEADERBOARD_TIE_CAP, SqliteLeaderboardProductStore } from "../../src/stores/leaderboard-product-store.ts";
import { SqliteWinnerReadStore } from "../../src/stores/winner-read-store.ts";

// The operational tables commitAcceptedRange checks and cleans, reduced to what it reads.
function operationalSchema(db: Database.Database, jobs: string[]): void {
  db.exec(`
    CREATE TABLE campaigns (campaign_id TEXT PRIMARY KEY, semantics_revision TEXT NOT NULL);
    CREATE TABLE jobs (job_id TEXT PRIMARY KEY, campaign_id TEXT NOT NULL, account_id TEXT NOT NULL, state TEXT NOT NULL);
    CREATE TABLE submission_receipts (submission_id TEXT PRIMARY KEY, job_id TEXT NOT NULL UNIQUE, generation TEXT NOT NULL DEFAULT '1',
      content_hash TEXT NOT NULL DEFAULT 'h', received_at_ms INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE accepted_submission_tombstones (submission_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, generation TEXT NOT NULL,
      content_hash TEXT NOT NULL, account_id TEXT NOT NULL, campaign_id TEXT NOT NULL, received_at_ms INTEGER NOT NULL);
    CREATE TABLE reported_intervals (job_id TEXT PRIMARY KEY, submission_id TEXT NOT NULL UNIQUE);
    CREATE TABLE submission_replay_claims (submission_id TEXT NOT NULL, replay_id TEXT NOT NULL);
    CREATE TABLE replay_jobs (replay_id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE outbox (outbox_id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload_json TEXT NOT NULL, dispatched_at_ms INTEGER);
    CREATE TABLE lease_requests (account_id TEXT NOT NULL, request_id TEXT NOT NULL, job_id TEXT NOT NULL);
    CREATE TABLE returned_jobs (job_id TEXT PRIMARY KEY);
    CREATE TABLE accounts (account_id TEXT PRIMARY KEY, robohash_id TEXT NOT NULL);
    CREATE TABLE contribution_aliases (account_id TEXT PRIMARY KEY, alias TEXT, opted_in INTEGER, deleted INTEGER);
    CREATE TABLE contribution_suppressed (identity_key TEXT PRIMARY KEY);
    INSERT INTO campaigns VALUES ('camp', 'sem');`);
  for (const job of jobs) {
    db.prepare("INSERT INTO jobs VALUES (?, 'camp', 'alice', 'submitted')").run(job);
    db.prepare("INSERT INTO submission_receipts (submission_id, job_id) VALUES (?, ?)").run(`s-${job}`, job);
    db.prepare("INSERT INTO reported_intervals VALUES (?, ?)").run(job, `s-${job}`);
  }
}

test("ties beyond the cap are counted, the earliest finds are kept, and personal bests still record them", () => {
  const directory = mkdtempSync(join(tmpdir(), "p046-ties-"));
  try {
    const path = join(directory, "db.sqlite");
    const db = new Database(path);
    operationalSchema(db, ["job-1", "job-2", "job-3"]);
    const products = new SqliteLeaderboardProductStore(db);
    const start = 0x1234567n << 36n, end = 0x1234568n << 36n;
    // Length-16 programs end in a non-zero nibble, so every candidate decodes to a 16-nibble program.
    const program = (index: number, accountId: string) => ({ programLength: 16, outputLength: "50",
      candidateId: (start + BigInt(index * 16 + 1)).toString(), candidateRange: { startId: start.toString(), endId: end.toString() },
      contributors: [{ accountId, role: "primary" as const, assuranceLabel: "trusted" as const }] });
    products.commitAcceptedRange({ decisionId: "d-1", campaignId: "camp", semanticsRevision: "sem", acceptedJobIds: ["job-1"],
      programs: Array.from({ length: LEADERBOARD_TIE_CAP - 2 }, (_, index) => program(index, "alice")), committedAtMs: 1 });
    products.commitAcceptedRange({ decisionId: "d-2", campaignId: "camp", semanticsRevision: "sem", acceptedJobIds: ["job-2"],
      programs: Array.from({ length: 7 }, (_, index) => program(LEADERBOARD_TIE_CAP - 2 + index, "carol")), committedAtMs: 2 });
    // A result lists at most 1,000 ties per length and counts the others.
    products.commitAcceptedRange({ decisionId: "d-3", campaignId: "camp", semanticsRevision: "sem", acceptedJobIds: ["job-3"],
      programs: [program(LEADERBOARD_TIE_CAP + 5, "carol")],
      unlistedTies: [{ programLength: 16, outputLength: "50", count: 268_000_000 }], committedAtMs: 3 });
    const count = (sql: string) => (db.prepare(sql).get() as { count: number }).count;
    assert.equal(count("SELECT COUNT(*) AS count FROM leaderboard_programs"), LEADERBOARD_TIE_CAP);
    assert.equal(count("SELECT tied_programs AS count FROM leaderboard_score_batches"), LEADERBOARD_TIE_CAP + 6 + 268_000_000);
    assert.equal(count("SELECT COUNT(*) AS count FROM leaderboard_program_contributors WHERE contributor_account_id='carol'"), 2,
      "only carol's two programs inside the cap are stored as leaderboard rows");
    assert.equal(count("SELECT COUNT(*) AS count FROM leaderboard_programs WHERE candidate_id=?".replace("?", `'${program(0, "x").candidateId}'`)), 1,
      "the earliest find is kept");
    assert.deepEqual(db.prepare("SELECT account_id, output_length FROM account_personal_bests ORDER BY account_id").all(),
      [{ account_id: "alice", output_length: "50" }, { account_id: "carol", output_length: "50" }],
      "a contributor whose programs all fell beyond the cap would still keep its best");
    db.close();

    const winners = new SqliteWinnerReadStore(path);
    try {
      const [group] = winners.readCurrentWinners([{ campaignId: "camp", evaluator: { semanticsRevision: "sem" } }]);
      assert.equal(group?.winners.length, LEADERBOARD_TIE_CAP);
      assert.equal(group?.tiedPrograms, LEADERBOARD_TIE_CAP + 6 + 268_000_000);
      const finds = winners.readProfileFinds("carol", [{ campaignId: "camp", evaluator: { semanticsRevision: "sem" } }]);
      assert.equal(finds[0]?.currentWinner, true, "a tied winner is a current winner whether or not its program was kept");
    } finally { winners.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
