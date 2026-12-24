import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { SqliteContributionStore } from "../../src/stores/contribution-store.ts";
import { SqliteWinnerReadStore } from "../../src/stores/winner-read-store.ts";

test("winner reads use direct account ownership, fresh opt-in, validated replay, exact provenance and bounded projections", async () => {
  const directory = await mkdtemp(join(tmpdir(), "p18-winner-read-"));
  const path = join(directory, "test.sqlite");
  const contributions = new SqliteContributionStore(path);
  const winners = new SqliteWinnerReadStore(path);
  const db = new Database(path);
  db.exec(`
    CREATE TABLE accounts (account_id TEXT PRIMARY KEY, robohash_id TEXT NOT NULL UNIQUE);
    CREATE TABLE jobs (job_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, length INTEGER NOT NULL, start_id TEXT NOT NULL, end_id TEXT NOT NULL, semantics_revision TEXT NOT NULL);
    CREATE TABLE submission_receipts (submission_id TEXT PRIMARY KEY, job_id TEXT NOT NULL);
    CREATE TABLE submission_replay_claims (submission_id TEXT NOT NULL, replay_id TEXT NOT NULL, candidate_id TEXT NOT NULL, claimed_score TEXT NOT NULL);
    CREATE TABLE replay_jobs (replay_id TEXT PRIMARY KEY, state TEXT NOT NULL, termination TEXT, actual_score TEXT, claimed_score TEXT NOT NULL, candidate_id TEXT NOT NULL, semantics_revision TEXT NOT NULL, length INTEGER NOT NULL);
  `);
  try {
    // A candidate ID holds its program in the leading nibbles of a 16-nibble space.
    const candidateId = (program: string) => BigInt(`0x${program.padEnd(16, "0")}`).toString();
    const range = { startId: candidateId("1"), endId: candidateId("2") };
    const insert = (accountId: string, program: string, score: string, state = "replayed", termination: string | null = "halted", actual = score) => {
      const n = candidateId(program);
      db.prepare("INSERT INTO jobs VALUES(?,?,?,?,?,?)").run(`job-${n}`, accountId, 2, range.startId, range.endId, "sem-v1");
      db.prepare("INSERT INTO submission_receipts VALUES(?,?)").run(`receipt-${n}`, `job-${n}`);
      db.prepare("INSERT INTO submission_replay_claims VALUES(?,?,?,?)").run(`receipt-${n}`, `replay-${n}`, n, score);
      db.prepare("INSERT INTO replay_jobs VALUES(?,?,?,?,?,?,?,?)").run(`replay-${n}`, state, termination, actual, score, n, "sem-v1", 2);
    };
    db.prepare("INSERT INTO accounts VALUES (?, ?), (?, ?)").run("acct-a", "00000000-0000-4000-8000-000000000001", "acct-b", "00000000-0000-4000-8000-000000000002");
    await contributions.setAlias("acct-a", "Same Alias", true);
    await contributions.setAlias("acct-b", "Another Alias", true);
    insert("acct-a", "11", "90");
    insert("acct-a", "12", "99", "queued", null, null); // unvalidated
    insert("acct-a", "13", "100", "replayed", "halted", "101"); // score mismatch
    insert("acct-b", "14", "80");

    const rows = winners.readPublic([{accountId:"acct-a",rank:1},{accountId:"acct-b",rank:2}], 20);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0], { alias:"Same Alias", aliasSelected:true, robohashId:"00000000-0000-4000-8000-000000000001", contributionRank:1, programLength:2, program:"11", candidateId:candidateId("11"), outputLength:"90",
      semanticsRevision:"sem-v1", candidateRange:range });
    assert.equal(JSON.stringify(rows).includes("acct-a"), false);

    assert.deepEqual(winners.readAccount("acct-a"), [rows[0] && (({alias:_,aliasSelected:___,robohashId:____,contributionRank:__,...row}) => row)(rows[0])]);

    await contributions.setAlias("acct-a", "Same Alias", false);
    const anonymousWinners = winners.readPublic([{accountId:"acct-a",rank:1},{accountId:"acct-b",rank:2}], 20);
    assert.equal(anonymousWinners.length, 2, "opt-out keeps validated examples public under the anonymous avatar");
    assert.equal(anonymousWinners.find(row => row.robohashId === "00000000-0000-4000-8000-000000000001")?.aliasSelected, false);
    await contributions.setAlias("acct-a", "Same Alias", true);
    await contributions.suppressContributor({kind:"account",accountId:"acct-a"});
    assert.equal(winners.readPublic([{accountId:"acct-a",rank:1}], 20).length, 0, "account suppression removes its evidence");
    assert.equal(winners.readPublic([{accountId:"acct-b",rank:2}], 0).length, 0, "limit is capped down to zero");
  } finally {
    db.close(); winners.close(); contributions.close(); await rm(directory,{recursive:true,force:true});
  }
});
