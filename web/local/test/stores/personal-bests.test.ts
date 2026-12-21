import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { PERSONAL_BESTS_DDL, mergePersonalBests, recordPersonalBest, type PersonalBest } from "../../src/stores/personal-bests.ts";
import { SqliteWinnerReadStore } from "../../src/stores/winner-read-store.ts";

// A candidate is the program's nibbles followed by zeros; its range is the 7-nibble prefix that holds it.
const candidate = (program: string) => (BigInt(`0x${program}`) << BigInt(4 * (16 - program.length))).toString();
const rangeOf = (program: string) => { const prefix = BigInt(candidate(program)) >> 36n;
  return { startId: (prefix << 36n).toString(), endId: ((prefix + 1n) << 36n).toString() }; };
const PROGRAM_12 = candidate("12"), PROGRAM_13 = candidate("13"), PROGRAM_123 = candidate("123");
const START = rangeOf("12").startId, END = rangeOf("12").endId;
const best = (overrides: Partial<PersonalBest>): PersonalBest => ({ accountId: "a", campaignId: "c", semanticsRevision: "s", programLength: 2,
  outputLength: "90", candidateId: PROGRAM_12, startId: START, endId: END, contributors: 1, foundAtMs: 1, ...overrides });

test("a personal best only moves for a longer output, and ties keep the earlier find", () => {
  const db = new Database(":memory:");
  db.exec(PERSONAL_BESTS_DDL);
  recordPersonalBest(db, best({ outputLength: "90", candidateId: PROGRAM_12, foundAtMs: 1 }));
  recordPersonalBest(db, best({ outputLength: "90", candidateId: PROGRAM_13, foundAtMs: 2 }));
  recordPersonalBest(db, best({ outputLength: "89", candidateId: PROGRAM_13, foundAtMs: 3 }));
  assert.deepEqual(db.prepare("SELECT output_length, candidate_id, found_at_ms FROM account_personal_bests").get(),
    { output_length: "90", candidate_id: PROGRAM_12, found_at_ms: 1 });
  // Decimal strings compare by length first: 100 beats 99.
  recordPersonalBest(db, best({ outputLength: "100", candidateId: PROGRAM_13, foundAtMs: 4 }));
  assert.equal((db.prepare("SELECT output_length FROM account_personal_bests").get() as { output_length: string }).output_length, "100");

  recordPersonalBest(db, best({ accountId: "b", outputLength: "120", candidateId: PROGRAM_12 }));
  recordPersonalBest(db, best({ accountId: "b", programLength: 3, outputLength: "5", candidateId: PROGRAM_123, ...rangeOf("123") }));
  mergePersonalBests(db, "a", "b");
  assert.deepEqual(db.prepare("SELECT account_id, program_length, output_length FROM account_personal_bests ORDER BY program_length").all(),
    [{ account_id: "a", program_length: 2, output_length: "120" }, { account_id: "a", program_length: 3, output_length: "5" }]);
});

test("profiles keep finds the leaderboard no longer retains and flag current winners by score", () => {
  const directory = mkdtempSync(join(tmpdir(), "p046-bests-"));
  try {
    const path = join(directory, "db.sqlite");
    const db = new Database(path);
    db.exec(PERSONAL_BESTS_DDL);
    db.exec(`CREATE TABLE contribution_suppressed (identity_key TEXT PRIMARY KEY, identity_kind TEXT);
      CREATE TABLE leaderboard_score_batches (campaign_id TEXT, semantics_revision TEXT, program_length INTEGER, output_length TEXT);
      CREATE TABLE leaderboard_programs (campaign_id TEXT, semantics_revision TEXT, program_length INTEGER, output_length TEXT,
        candidate_id TEXT, start_id TEXT, end_id TEXT);
      CREATE TABLE leaderboard_program_contributors (campaign_id TEXT, semantics_revision TEXT, program_length INTEGER,
        candidate_id TEXT, contributor_account_id TEXT);`);
    // The top score at length 2 is 90; the account's program at 90 is not among the retained tied programs.
    db.prepare("INSERT INTO leaderboard_score_batches VALUES ('c','s',2,'90'),('c','s',3,'7')").run();
    recordPersonalBest(db, best({ outputLength: "90", contributors: 3 }));
    recordPersonalBest(db, best({ programLength: 3, outputLength: "5", candidateId: PROGRAM_123, ...rangeOf("123") }));
    db.close();
    const store = new SqliteWinnerReadStore(path);
    try {
      const finds = store.readProfileFinds("a", [{ campaignId: "c", evaluator: { semanticsRevision: "s" } }]);
      assert.deepEqual(finds.map(find => [find.program, find.outputLength, find.currentWinner, find.sharedWithOthers]),
        [["12", "90", true, 2], ["123", "5", false, 0]]);
      assert.deepEqual(store.readProfileFinds("a", []).map(find => find.currentWinner), [false, false],
        "a find in an inactive campaign is not a current winner");
      assert.equal(store.readAccount("a").length, 2);
    } finally { store.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
