import type Database from "better-sqlite3";

/**
 * Per-account range-status counters (Proposal 046).
 *
 * `/account` and contributor profiles used to count ranges by status by
 * scanning `validation_jobs`. Range compaction deletes those rows, so the
 * counts are kept here instead. Each range remembers which bucket it last
 * counted for each account (`range_status_marks`), and `syncRangeStatus`
 * moves counts by difference, so calling it after any state change is
 * idempotent and the counters cannot drift.
 *
 * The mapping is the one `accountContributionSummary` used: for each account,
 * its latest primary attempt on the range decides whether its submission was
 * received, and the range state decides the bucket.
 */
export const RANGE_STATUS_DDL = `
  CREATE TABLE IF NOT EXISTS account_range_status (
    account_id TEXT NOT NULL, campaign_id TEXT NOT NULL,
    validated INTEGER NOT NULL DEFAULT 0, being_checked INTEGER NOT NULL DEFAULT 0,
    under_review INTEGER NOT NULL DEFAULT 0, not_accepted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (account_id, campaign_id)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS range_status_marks (
    range_id TEXT NOT NULL, account_id TEXT NOT NULL, bucket TEXT NOT NULL,
    PRIMARY KEY (range_id, account_id)
  ) WITHOUT ROWID;
  -- The ten most recently received ranges per account and campaign, for /account.
  CREATE TABLE IF NOT EXISTS account_recent_ranges (
    account_id TEXT NOT NULL, campaign_id TEXT NOT NULL, range_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
    PRIMARY KEY (account_id, campaign_id, range_id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS account_recent_ranges_order ON account_recent_ranges(account_id, campaign_id, ordinal);
  CREATE TABLE IF NOT EXISTS range_status_meta (meta_key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

export type RangeStatusBucket = "validated" | "being_checked" | "under_review" | "not_accepted";
export const RANGE_STATUS_BUCKETS: readonly RangeStatusBucket[] = ["validated", "being_checked", "under_review", "not_accepted"];
export const RECENT_RANGES_PER_ACCOUNT = 10;
const RECEIVED = new Set(["submitted", "passed", "accepted", "rejected"]);

/** Range IDs are `${campaignId}:${startId}:${endId}`; anything else has no campaign. */
export function campaignOfRange(rangeId: string): string {
  const end = rangeId.lastIndexOf(":");
  const start = end > 0 ? rangeId.lastIndexOf(":", end - 1) : -1;
  return start > 0 ? rangeId.slice(0, start) : "";
}

export function bucketFor(rangeState: string, primaryState: string): RangeStatusBucket | undefined {
  if (rangeState === "accepted") return "validated";
  if (!RECEIVED.has(primaryState)) return undefined;
  if (["primary_assigned", "awaiting_replay", "tie_break_assigned"].includes(rangeState)) return "being_checked";
  if (rangeState === "needs_review") return "under_review";
  if (rangeState === "rejected") return "not_accepted";
  return undefined;
}

function adjust(db: Database.Database, accountId: string, campaignId: string, bucket: RangeStatusBucket, delta: number): void {
  db.prepare(`INSERT INTO account_range_status (account_id, campaign_id, ${bucket}) VALUES (?, ?, ?)
    ON CONFLICT(account_id, campaign_id) DO UPDATE SET ${bucket}=${bucket}+excluded.${bucket}`).run(accountId, campaignId, delta);
}

/** Recompute one range's contribution to every account's counters and recent list. */
export function syncRangeStatus(db: Database.Database, rangeId: string): void {
  const range = db.prepare("SELECT state FROM validation_ranges WHERE range_id=?").get(rangeId) as { state: string } | undefined;
  if (!range) return;
  const campaignId = campaignOfRange(rangeId);
  const latest = new Map<string, { state: string; ordinal: number }>();
  for (const row of db.prepare(`SELECT account_id, state, rowid AS ordinal FROM validation_jobs
      WHERE range_id=? AND role='primary' AND account_id IS NOT NULL ORDER BY cycle, rowid`).all(rangeId) as
      Array<{ account_id: string; state: string; ordinal: number }>)
    latest.set(row.account_id, { state: row.state, ordinal: row.ordinal });
  const wanted = new Map<string, RangeStatusBucket>();
  for (const [accountId, attempt] of latest) {
    const bucket = bucketFor(range.state, attempt.state);
    if (bucket) wanted.set(accountId, bucket);
  }
  const marks = db.prepare("SELECT account_id, bucket FROM range_status_marks WHERE range_id=?").all(rangeId) as
    Array<{ account_id: string; bucket: RangeStatusBucket }>;
  for (const mark of marks) {
    if (wanted.get(mark.account_id) === mark.bucket) { wanted.delete(mark.account_id); continue; }
    adjust(db, mark.account_id, campaignId, mark.bucket, -1);
    db.prepare("DELETE FROM range_status_marks WHERE range_id=? AND account_id=?").run(rangeId, mark.account_id);
  }
  for (const [accountId, bucket] of wanted) {
    adjust(db, accountId, campaignId, bucket, 1);
    db.prepare("INSERT INTO range_status_marks (range_id, account_id, bucket) VALUES (?, ?, ?)").run(rangeId, accountId, bucket);
  }
  for (const [accountId, attempt] of latest) {
    if (RECEIVED.has(attempt.state)) {
      db.prepare(`INSERT INTO account_recent_ranges (account_id, campaign_id, range_id, ordinal) VALUES (?, ?, ?, ?)
        ON CONFLICT(account_id, campaign_id, range_id) DO UPDATE SET ordinal=excluded.ordinal`).run(accountId, campaignId, rangeId, attempt.ordinal);
      db.prepare(`DELETE FROM account_recent_ranges WHERE account_id=? AND campaign_id=? AND range_id NOT IN (
          SELECT range_id FROM account_recent_ranges WHERE account_id=? AND campaign_id=? ORDER BY ordinal DESC LIMIT ?)`)
        .run(accountId, campaignId, accountId, campaignId, RECENT_RANGES_PER_ACCOUNT);
    } else {
      db.prepare("DELETE FROM account_recent_ranges WHERE account_id=? AND campaign_id=? AND range_id=?").run(accountId, campaignId, rangeId);
    }
  }
}

/** Build the counters once from the existing validation tables. */
export function backfillRangeStatus(db: Database.Database): void {
  if (db.prepare("SELECT 1 FROM range_status_meta WHERE meta_key='backfill_v1'").get()) return;
  db.transaction(() => {
    for (const { range_id } of db.prepare("SELECT range_id FROM validation_ranges ORDER BY range_id").all() as Array<{ range_id: string }>)
      syncRangeStatus(db, range_id);
    db.prepare("INSERT INTO range_status_meta (meta_key, value) VALUES ('backfill_v1', '1')").run();
  }).immediate();
}

export interface RangeStatusCounts { validated: number; beingChecked: number; underReview: number; notAccepted: number }

/** Counts for one account, in one campaign or (with no campaign) across all of them. */
export function readRangeStatus(db: Database.Database, accountId: string, campaignId?: string): RangeStatusCounts {
  const row = db.prepare(`SELECT COALESCE(SUM(validated),0) AS validated, COALESCE(SUM(being_checked),0) AS being_checked,
      COALESCE(SUM(under_review),0) AS under_review, COALESCE(SUM(not_accepted),0) AS not_accepted
    FROM account_range_status WHERE account_id=? AND (? IS NULL OR campaign_id=?)`).get(accountId, campaignId ?? null, campaignId ?? null) as
    { validated: number; being_checked: number; under_review: number; not_accepted: number };
  return { validated: row.validated, beingChecked: row.being_checked, underReview: row.under_review, notAccepted: row.not_accepted };
}

/** The account's most recently received ranges, newest first, with their current range state. */
export function readRecentRanges(db: Database.Database, accountId: string, campaignId: string): Array<{ rangeId: string; state: string }> {
  return (db.prepare(`SELECT r.range_id, v.state FROM account_recent_ranges r
      LEFT JOIN validation_ranges v ON v.range_id=r.range_id
      WHERE r.account_id=? AND r.campaign_id=? ORDER BY r.ordinal DESC LIMIT ?`).all(accountId, campaignId, RECENT_RANGES_PER_ACCOUNT) as
      Array<{ range_id: string; state: string | null }>)
    // A range missing from validation_ranges has been compacted, which only happens once it is accepted.
    .map(row => ({ rangeId: row.range_id, state: row.state ?? "accepted" }));
}
