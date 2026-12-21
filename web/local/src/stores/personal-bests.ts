import type Database from "better-sqlite3";

/**
 * Each account's best program per length (Proposal 046).
 *
 * Profiles used to read an account's finds from `leaderboard_programs`, so a
 * find disappeared when its score fell out of the retained top 100 or its
 * program was cut by the tie cap. This table keeps one row per account,
 * campaign, evaluator revision and length, so profiles stay correct however
 * hard the shared leaderboard is pruned.
 *
 * A better row has a longer output; on equal output the earlier find stays.
 * `contributors` is the number of accounts credited with that program; a
 * range commits once, so it is final when written.
 */
export const PERSONAL_BESTS_DDL = `
  CREATE TABLE IF NOT EXISTS account_personal_bests (
    account_id TEXT NOT NULL, campaign_id TEXT NOT NULL, semantics_revision TEXT NOT NULL,
    program_length INTEGER NOT NULL, output_length TEXT NOT NULL, candidate_id TEXT NOT NULL,
    start_id TEXT NOT NULL, end_id TEXT NOT NULL, contributors INTEGER NOT NULL DEFAULT 1,
    found_at_ms INTEGER NOT NULL,
    PRIMARY KEY (account_id, campaign_id, semantics_revision, program_length)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS personal_bests_meta (meta_key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

export interface PersonalBest {
  accountId: string; campaignId: string; semanticsRevision: string; programLength: number; outputLength: string;
  candidateId: string; startId: string; endId: string; contributors: number; foundAtMs: number;
}

/** Output lengths are decimal strings of any size: longer text is larger. */
const BETTER = `(length(excluded.output_length) > length(account_personal_bests.output_length)
  OR (length(excluded.output_length) = length(account_personal_bests.output_length)
    AND excluded.output_length > account_personal_bests.output_length))`;

export function recordPersonalBest(db: Database.Database, best: PersonalBest): void {
  db.prepare(`INSERT INTO account_personal_bests (account_id, campaign_id, semantics_revision, program_length, output_length,
      candidate_id, start_id, end_id, contributors, found_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_id, campaign_id, semantics_revision, program_length) DO UPDATE SET
      output_length=excluded.output_length, candidate_id=excluded.candidate_id, start_id=excluded.start_id,
      end_id=excluded.end_id, contributors=excluded.contributors, found_at_ms=excluded.found_at_ms
    WHERE ${BETTER}`).run(best.accountId, best.campaignId, best.semanticsRevision, best.programLength, best.outputLength,
    best.candidateId, best.startId, best.endId, best.contributors, best.foundAtMs);
}

/** Fill the table once from the programs the leaderboard still retains. */
export function backfillPersonalBests(db: Database.Database): void {
  if (db.prepare("SELECT 1 FROM personal_bests_meta WHERE meta_key='backfill_v1'").get()) return;
  db.transaction(() => {
    const rows = db.prepare(`SELECT c.contributor_account_id AS account_id, p.campaign_id, p.semantics_revision, p.program_length,
        p.output_length, p.candidate_id, p.start_id, p.end_id,
        (SELECT COUNT(*) FROM leaderboard_program_contributors o WHERE o.campaign_id=p.campaign_id
          AND o.semantics_revision=p.semantics_revision AND o.program_length=p.program_length AND o.candidate_id=p.candidate_id) AS contributors
      FROM leaderboard_program_contributors c JOIN leaderboard_programs p ON p.campaign_id=c.campaign_id
        AND p.semantics_revision=c.semantics_revision AND p.program_length=c.program_length AND p.candidate_id=c.candidate_id
      ORDER BY p.rowid`).all() as Array<{ account_id: string; campaign_id: string; semantics_revision: string; program_length: number;
        output_length: string; candidate_id: string; start_id: string; end_id: string; contributors: number }>;
    for (const row of rows) recordPersonalBest(db, { accountId: row.account_id, campaignId: row.campaign_id,
      semanticsRevision: row.semantics_revision, programLength: row.program_length, outputLength: row.output_length,
      candidateId: row.candidate_id, startId: row.start_id, endId: row.end_id, contributors: row.contributors, foundAtMs: 0 });
    db.prepare("INSERT INTO personal_bests_meta (meta_key, value) VALUES ('backfill_v1', '1')").run();
  }).immediate();
}

/** Move a merged account's bests to the surviving account, keeping the better of each pair. */
export function mergePersonalBests(db: Database.Database, survivor: string, loser: string): void {
  const rows = db.prepare("SELECT * FROM account_personal_bests WHERE account_id=?").all(loser) as Array<Record<string, any>>;
  for (const row of rows) recordPersonalBest(db, { accountId: survivor, campaignId: row.campaign_id,
    semanticsRevision: row.semantics_revision, programLength: row.program_length, outputLength: row.output_length,
    candidateId: row.candidate_id, startId: row.start_id, endId: row.end_id, contributors: row.contributors, foundAtMs: row.found_at_ms });
  db.prepare("DELETE FROM account_personal_bests WHERE account_id=?").run(loser);
}
