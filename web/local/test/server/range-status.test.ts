import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { CandidateRangeValidationService } from "../../src/server/candidate-range-validation.ts";
import { backfillRangeStatus, campaignOfRange, readRangeStatus, readRecentRanges } from "../../src/server/range-status.ts";

/** The scan `accountContributionSummary` used before Proposal 046, kept here as the reference. */
function scan(db: Database.Database, accountId: string, campaignId: string) {
  const prefix = `${campaignId}:`;
  const cte = `WITH account_ranges AS (
      SELECT vr.range_id, vr.state, v.state AS primary_state, v.rowid AS validation_order,
        ROW_NUMBER() OVER (PARTITION BY vr.range_id ORDER BY v.cycle DESC, v.rowid DESC) AS attempt_rank
      FROM validation_ranges vr JOIN validation_jobs v ON v.range_id=vr.range_id AND v.role='primary'
      WHERE v.account_id=? AND substr(vr.range_id,1,?)=?)`;
  const grouped = db.prepare(`${cte} SELECT state, primary_state, COUNT(*) AS count FROM account_ranges WHERE attempt_rank=1
    GROUP BY state, primary_state`).all(accountId, prefix.length, prefix) as Array<{ state: string; primary_state: string; count: number }>;
  const received = (state: string) => ["submitted", "passed", "accepted", "rejected"].includes(state);
  const sum = (filter: (row: { state: string; primary_state: string }) => boolean) =>
    grouped.filter(filter).reduce((total, row) => total + row.count, 0);
  const recent = db.prepare(`${cte} SELECT range_id FROM account_ranges WHERE attempt_rank=1
    AND primary_state IN ('submitted','passed','accepted','rejected') ORDER BY validation_order DESC LIMIT 10`)
    .all(accountId, prefix.length, prefix) as Array<{ range_id: string }>;
  return {
    counts: {
      validated: sum(row => row.state === "accepted"),
      beingChecked: sum(row => received(row.primary_state) && ["primary_assigned", "awaiting_replay", "tie_break_assigned"].includes(row.state)),
      underReview: sum(row => received(row.primary_state) && row.state === "needs_review"),
      notAccepted: sum(row => received(row.primary_state) && row.state === "rejected"),
    },
    recent: recent.map(row => row.range_id),
  };
}

/** A small deterministic random source, so failures reproduce. */
function random(seed: number) {
  let state = seed;
  return () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648; };
}

test("range IDs carry their campaign", () => {
  assert.equal(campaignOfRange("campaign-1:0:68719476736"), "campaign-1");
  assert.equal(campaignOfRange("with:colon:0:16"), "with:colon");
  assert.equal(campaignOfRange("r1"), "");
});

test("counters equal the old scan through random validation histories", () => {
  const seen = { validated: 0, beingChecked: 0, underReview: 0, recent: 0 };
  for (const seed of [1, 2, 3, 4, 5]) {
    const db = new Database(":memory:");
    const now = { value: 1_000 };
    let id = 0;
    const service = new CandidateRangeValidationService(db, { clock: () => now.value, idFactory: () => `id-${seed}-${++id}` });
    const next = random(seed);
    const pick = <T>(items: T[]) => items[Math.floor(next() * items.length)]!;
    const accounts = ["a", "b", "c", "d", "e"];
    for (const account of accounts) service.ensureAccount(account, account === "e");
    const ranges: string[] = [];
    for (let step = 0; step < 1500; step++) {
      now.value += 1_000;
      try {
        const action = next();
        if (action < 0.15 || ranges.length === 0) {
          const range = `${pick(["c1", "c2"])}:${ranges.length}:${ranges.length + 1}`;
          service.createRange(range);
          ranges.push(range);
        } else if (action < 0.45) {
          const range = pick(ranges);
          const queued = service.jobs(range).find(job => job.state === "queued");
          if (queued) service.assign(range, queued.role, pick(accounts), 5_000);
        } else if (action < 0.8) {
          const assigned = service.jobs(pick(ranges)).find(job => job.state === "assigned");
          if (assigned) service.submitValidation(assigned.jobId, assigned.generation, pick(["x", "y"]), next() > 0.1);
        } else if (action < 0.9) {
          const assigned = service.jobs(pick(ranges)).find(job => job.state === "assigned");
          if (assigned) { now.value = assigned.expiresAt + 1; service.expire(assigned.jobId, assigned.generation); }
        } else {
          const range = pick(ranges);
          if (service.range(range).state === "needs_review") {
            const passing = service.jobs(range).find(job => job.valid === true);
            if (passing && next() < 0.5) service.adminSelect(range, passing.jobId);
            else service.adminRejectAllAndRestart(range);
          }
        }
      } catch (error) {
        // Policy refusals (same account for two roles, low reliability, …) are expected; anything else is not.
        if (!(error instanceof RangeError)) throw error;
      }
      for (const account of accounts) for (const campaign of ["c1", "c2"]) {
        const reference = scan(db, account, campaign);
        for (const key of ["validated", "beingChecked", "underReview"] as const) seen[key] = Math.max(seen[key], reference.counts[key]);
        seen.recent = Math.max(seen.recent, reference.recent.length);
        assert.deepEqual(readRangeStatus(db, account, campaign), reference.counts, `seed ${seed} step ${step} ${account}/${campaign}`);
        assert.deepEqual(readRecentRanges(db, account, campaign).map(range => range.rangeId), reference.recent,
          `recent ranges, seed ${seed} step ${step} ${account}/${campaign}`);
      }
    }
    // Rebuilding from scratch gives the same counters as incremental updates.
    const incremental = accounts.map(account => readRangeStatus(db, account));
    db.exec("DELETE FROM account_range_status; DELETE FROM range_status_marks; DELETE FROM account_recent_ranges; DELETE FROM range_status_meta");
    backfillRangeStatus(db);
    assert.deepEqual(accounts.map(account => readRangeStatus(db, account)), incremental, `backfill, seed ${seed}`);
    service.close();
    db.close();
  }
  // Guard against a run that never leaves the empty state.
  for (const [key, value] of Object.entries(seen)) assert.ok(value > 0, `the random histories should reach ${key}`);
  assert.equal(seen.recent, 10, "some account should fill its recent-ranges list");
});
