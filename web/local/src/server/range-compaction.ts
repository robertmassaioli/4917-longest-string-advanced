import type Database from "better-sqlite3";
import { campaignOfRange } from "./range-status.ts";

/**
 * Range compaction (Proposal 046, "Range compaction").
 *
 * An accepted range whose product is committed keeps validation detail rows
 * forever unless something removes them. Once the grace period has passed,
 * compaction deletes every per-range row and records the range in
 * `settled_range_intervals`, merged with its neighbours. Ranges are issued in
 * order, so a fully searched campaign ends with one interval row.
 *
 * Interval bounds are 20-digit zero-padded decimal, so text order is numeric
 * order and neighbours can be found by equality.
 */
export const SETTLED_RANGE_GRACE_MS = 60 * 60 * 1000;
export const COMPACTION_BATCH_SIZE = 500;
export const DEFAULT_MAX_RANGES_IN_PROGRESS = 200_000;

export const RANGE_COMPACTION_DDL = `
  CREATE TABLE IF NOT EXISTS settled_range_intervals (
    campaign_id TEXT NOT NULL, start_id TEXT NOT NULL, end_id TEXT NOT NULL,
    PRIMARY KEY (campaign_id, start_id)
  ) WITHOUT ROWID;
  CREATE UNIQUE INDEX IF NOT EXISTS settled_range_intervals_by_end ON settled_range_intervals(campaign_id, end_id);
  -- Live validation_ranges rows, kept by triggers so the lease path never counts the table.
  CREATE TABLE IF NOT EXISTS storage_counters (counter_key TEXT PRIMARY KEY, value INTEGER NOT NULL) WITHOUT ROWID;
`;

const pad = (value: bigint | string) => BigInt(value).toString().padStart(20, "0");

/** Split `${campaignId}:${start}:${end}`; undefined for range IDs not in that form. */
export function parseRangeId(rangeId: string): { campaignId: string; startId: bigint; endId: bigint } | undefined {
  const campaignId = campaignOfRange(rangeId);
  if (!campaignId) return undefined;
  const [start, end] = rangeId.slice(campaignId.length + 1).split(":");
  if (!start || !end || !/^(0|[1-9][0-9]*)$/.test(start) || !/^(0|[1-9][0-9]*)$/.test(end)) return undefined;
  const startId = BigInt(start), endId = BigInt(end);
  return endId > startId ? { campaignId, startId, endId } : undefined;
}

/** Create the settled-interval table, the tombstone and replay links compaction needs, and the live-range counter. */
export function installRangeCompactionSchema(db: Database.Database): void {
  db.exec(RANGE_COMPACTION_DDL);
  const tombstoneColumns = db.prepare("PRAGMA table_info(accepted_submission_tombstones)").all() as Array<{ name: string }>;
  if (!tombstoneColumns.some(column => column.name === "range_id")) {
    db.exec("ALTER TABLE accepted_submission_tombstones ADD COLUMN range_id TEXT");
    // Tombstones written before this change cannot be tied to a range; the service is not live, so drop them.
    db.exec("DELETE FROM accepted_submission_tombstones");
  }
  db.exec("CREATE INDEX IF NOT EXISTS accepted_submission_tombstones_by_range ON accepted_submission_tombstones(range_id)");
  const replayColumns = db.prepare("PRAGMA table_info(replay_jobs)").all() as Array<{ name: string }>;
  if (!replayColumns.some(column => column.name === "claim_range_id")) db.exec("ALTER TABLE replay_jobs ADD COLUMN claim_range_id TEXT");
  db.exec("CREATE INDEX IF NOT EXISTS replay_jobs_by_claim_range ON replay_jobs(claim_range_id)");
  db.transaction(() => {
    if (!db.prepare("SELECT 1 FROM storage_counters WHERE counter_key='live_ranges'").get())
      db.prepare("INSERT INTO storage_counters (counter_key, value) SELECT 'live_ranges', COUNT(*) FROM validation_ranges").run();
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS validation_ranges_count_insert AFTER INSERT ON validation_ranges
        BEGIN UPDATE storage_counters SET value=value+1 WHERE counter_key='live_ranges'; END;
      CREATE TRIGGER IF NOT EXISTS validation_ranges_count_delete AFTER DELETE ON validation_ranges
        BEGIN UPDATE storage_counters SET value=value-1 WHERE counter_key='live_ranges'; END;`);
  }).immediate();
}

export function liveRangeCount(db: Database.Database): number {
  return (db.prepare("SELECT value FROM storage_counters WHERE counter_key='live_ranges'").get() as { value: number } | undefined)?.value ?? 0;
}

/** True when [startId, endId) lies inside one settled interval of the campaign. */
export function isRangeSettled(db: Database.Database, campaignId: string, startId: bigint, endId: bigint): boolean {
  const row = db.prepare(`SELECT end_id FROM settled_range_intervals WHERE campaign_id=? AND start_id<=?
    ORDER BY start_id DESC LIMIT 1`).get(campaignId, pad(startId)) as { end_id: string } | undefined;
  return !!row && row.end_id >= pad(endId);
}

function mergeInterval(db: Database.Database, campaignId: string, startId: bigint, endId: bigint): void {
  let start = pad(startId), end = pad(endId);
  const before = db.prepare("SELECT start_id FROM settled_range_intervals WHERE campaign_id=? AND end_id=?").get(campaignId, start) as
    { start_id: string } | undefined;
  if (before) { db.prepare("DELETE FROM settled_range_intervals WHERE campaign_id=? AND start_id=?").run(campaignId, before.start_id); start = before.start_id; }
  const after = db.prepare("SELECT end_id FROM settled_range_intervals WHERE campaign_id=? AND start_id=?").get(campaignId, end) as
    { end_id: string } | undefined;
  if (after) { db.prepare("DELETE FROM settled_range_intervals WHERE campaign_id=? AND start_id=?").run(campaignId, end); end = after.end_id; }
  db.prepare("INSERT INTO settled_range_intervals (campaign_id, start_id, end_id) VALUES (?, ?, ?)").run(campaignId, start, end);
}

/** A replay is kept while a verified best, a live claim, or a retained leaderboard program still points at it. */
function deleteSettledReplays(db: Database.Database, rangeId: string): number {
  const replays = db.prepare(`SELECT replay_id, semantics_revision, length, candidate_id FROM replay_jobs r
    WHERE claim_range_id=? AND state IN ('replayed','rejected')
      AND NOT EXISTS (SELECT 1 FROM submission_replay_claims c WHERE c.replay_id=r.replay_id)
      AND NOT EXISTS (SELECT 1 FROM verified_bests b WHERE b.replay_id=r.replay_id)`).all(rangeId) as
    Array<{ replay_id: string; semantics_revision: string; length: number; candidate_id: string }>;
  const retained = db.prepare(`SELECT 1 FROM leaderboard_programs WHERE semantics_revision=? AND program_length=? AND candidate_id=? LIMIT 1`);
  let deleted = 0;
  for (const replay of replays) {
    // Replays store the effective program ID; leaderboard programs store its 16-nibble candidate.
    const candidate = (BigInt(replay.candidate_id) << BigInt(4 * (16 - replay.length))).toString();
    if (retained.get(replay.semantics_revision, replay.length, candidate)) continue;
    db.prepare("DELETE FROM replay_witnesses WHERE replay_id=?").run(replay.replay_id);
    db.prepare("DELETE FROM replay_jobs WHERE replay_id=?").run(replay.replay_id);
    deleted++;
  }
  return deleted;
}

function compactRange(db: Database.Database, rangeId: string, cycle: number, interval: { campaignId: string; startId: bigint; endId: bigint }) {
  const jobIds = (db.prepare("SELECT job_id FROM validation_jobs WHERE range_id=?").all(rangeId) as Array<{ job_id: string }>).map(row => row.job_id);
  const deleteEvent = db.prepare("DELETE FROM validation_events WHERE event_key=?");
  const deleteHistory = db.prepare("DELETE FROM validation_job_history WHERE job_id=?");
  for (const jobId of jobIds) {
    for (const key of [`accepted:${jobId}`, `invalid:${jobId}`, `agreement:${rangeId}:${jobId}`, `outlier:${rangeId}:${jobId}`]) deleteEvent.run(key);
    deleteHistory.run(jobId);
  }
  const deleteDecision = db.prepare("DELETE FROM accepted_product_decisions WHERE decision_id=?");
  for (let index = 1; index <= cycle; index++) deleteDecision.run(`${rangeId}:cycle:${index}`);
  const replays = deleteSettledReplays(db, rangeId);
  db.prepare("DELETE FROM validation_jobs WHERE range_id=?").run(rangeId);
  db.prepare("DELETE FROM validation_cycles WHERE range_id=?").run(rangeId);
  db.prepare("DELETE FROM range_status_marks WHERE range_id=?").run(rangeId);
  db.prepare("DELETE FROM accepted_submission_tombstones WHERE range_id=?").run(rangeId);
  db.prepare("DELETE FROM validation_ranges WHERE range_id=?").run(rangeId);
  mergeInterval(db, interval.campaignId, interval.startId, interval.endId);
  return replays;
}

/**
 * Compact settled ranges in batches, one short transaction per batch, until
 * none are due or `maxBatches` is reached.
 */
export function compactSettledRanges(db: Database.Database, nowMs: number,
    options: { graceMs?: number; batchSize?: number; maxBatches?: number } = {}): { ranges: number; replays: number; batches: number } {
  const graceMs = options.graceMs ?? SETTLED_RANGE_GRACE_MS, batchSize = options.batchSize ?? COMPACTION_BATCH_SIZE;
  const maxBatches = options.maxBatches ?? 20;
  // Accepted ranges whose cleanup marker was never set (it is only set while raw
  // findings are present) start their grace period now instead of never.
  db.prepare(`UPDATE validation_ranges SET cleanup_eligible_at=? WHERE state='accepted' AND ingestion_complete=1 AND cleanup_eligible_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM validation_jobs j WHERE j.range_id=validation_ranges.range_id AND j.state IN ('queued','assigned','submitted'))`).run(nowMs);
  const due = db.prepare(`SELECT r.range_id, r.cycle FROM validation_ranges r
    WHERE r.state='accepted' AND r.ingestion_complete=1 AND r.cleanup_eligible_at<=? AND r.range_id>?
      AND EXISTS (SELECT 1 FROM accepted_product_decisions d WHERE d.decision_id=r.range_id||':cycle:'||r.cycle)
      AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.validation_range_id=r.range_id)
      AND NOT EXISTS (SELECT 1 FROM validation_jobs v WHERE v.range_id=r.range_id AND v.state IN ('queued','assigned','submitted'))
    ORDER BY r.range_id LIMIT ?`);
  const ready = db.prepare("SELECT start_id, end_id FROM ready_intervals WHERE campaign_id=?");
  let ranges = 0, replays = 0, batches = 0, after = "";
  while (batches < maxBatches) {
    const rows = due.all(nowMs - graceMs, after, batchSize) as Array<{ range_id: string; cycle: number }>;
    if (!rows.length) break;
    batches++;
    after = rows.at(-1)!.range_id;
    db.transaction(() => {
      for (const row of rows) {
        const interval = parseRangeId(row.range_id);
        if (!interval) continue; // Not an allocator-issued range; it has no interval to record.
        // Work that was handed back must never be issued again over a settled range.
        const overlapsReady = (ready.all(interval.campaignId) as Array<{ start_id: string; end_id: string }>)
          .some(item => BigInt(item.start_id) < interval.endId && BigInt(item.end_id) > interval.startId);
        if (overlapsReady) continue;
        replays += compactRange(db, row.range_id, row.cycle, interval);
        ranges++;
      }
    }).immediate();
    if (rows.length < batchSize) break;
  }
  return { ranges, replays, batches };
}
