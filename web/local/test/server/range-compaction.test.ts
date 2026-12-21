import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { effectiveProgramLength, type AssignedInterval } from "../../../../shared/domain.ts";
import { LocalDomainService } from "../../src/server/local-service.ts";
import { isRangeSettled, parseRangeId } from "../../src/server/range-compaction.ts";

const HOUR = 3_600_000;
const PER_RANGE_TABLES = ["validation_ranges", "validation_jobs", "validation_job_history", "validation_cycles", "validation_events",
  "accepted_submission_tombstones", "accepted_product_decisions", "range_status_marks", "jobs", "submission_receipts", "replay_jobs", "replay_witnesses"];

function harness(context: TestContext, options: { maxRangesInProgress?: number } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "p046-compaction-"));
  const path = join(directory, "campaign.sqlite");
  const now = { value: 1_800_000_000_000 };
  let id = 0;
  const service = new LocalDomainService(path, { clock: () => now.value, idFactory: () => `c-${++id}`, ...options });
  service.createCampaign({ campaignId: "camp", length: 16, evaluator: { semanticsRevision: "sem", buildId: "build" } });
  context.after(() => { service.close(); rmSync(directory, { recursive: true, force: true }); });
  const count = (table: string) => {
    const db = new Database(path, { readonly: true });
    try { return (db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count; } finally { db.close(); }
  };
  return { service, path, now, count };
}

function resultFor(assignment: AssignedInterval, winner = false) {
  const width = BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId);
  const candidateId = assignment.interval.startId;
  return { protocolVersion: 3, kind: "unit-result", jobId: assignment.jobId, campaignId: assignment.campaignId,
    leaseGeneration: assignment.lease.generation, evaluator: assignment.evaluator,
    outcomes: { halted: winner ? "1" : "0", cycled: (winner ? width - 1n : width).toString(), pruned: "0", errors: "0" },
    winnersByLength: winner ? { [effectiveProgramLength(BigInt(candidateId), 16)]: { bestScore: "1", winners: [{ id: candidateId }] } } : {} } as const;
}

/** Lease one range to a primary and its replay to a second account; optionally submit both. */
function leasePair(service: LocalDomainService, index: number) {
  const primary = service.requestCandidateRanges({ accountId: "alice", campaignId: "camp", requestId: `p-${index}`, requestedRanges: 1 });
  const replay = service.requestCandidateRanges({ accountId: "bob", campaignId: "camp", requestId: `r-${index}`, requestedRanges: 1 });
  assert.equal(primary.status, "leased"); assert.equal(replay.status, "leased");
  if (primary.status !== "leased" || replay.status !== "leased") throw new Error("lease failed");
  assert.deepEqual(primary.assignment.interval, replay.assignment.interval);
  return { primary: primary.assignment, replay: replay.assignment };
}
function settle(service: LocalDomainService, pair: ReturnType<typeof leasePair>, winner = false) {
  for (const [accountId, assignment] of [["alice", pair.primary], ["bob", pair.replay]] as const) {
    service.submit({ accountId, submissionId: `s-${assignment.jobId}`, assignment, result: resultFor(assignment, winner) });
    service.ingestOne(`s-${assignment.jobId}`);
  }
}

test("settled ranges are compacted to one interval after the grace period, keeping every account count", context => {
  const { service, path, now, count } = harness(context);
  const pairs = [0, 1, 2, 3].map(index => leasePair(service, index));
  // Ranges 0, 2 and 3 settle first, so compaction has to merge around a gap.
  for (const index of [0, 2, 3]) settle(service, pairs[index]!);
  const before = service.accountContributionSummary("alice", "camp");
  assert.equal(before.validatedRanges, 3);

  now.value += HOUR - 1;
  service.runStorageMaintenance();
  assert.equal(count("validation_ranges"), 4, "nothing is compacted inside the grace period");

  now.value += 60_000; // compaction runs once a minute
  const compaction = service.runStorageMaintenance().find(run => run.task === "range-compaction");
  assert.deepEqual(compaction?.result, { ranges: 3, replays: 0, batches: 1 });
  const db = new Database(path, { readonly: true });
  const intervals = () => db.prepare("SELECT start_id, end_id FROM settled_range_intervals").all() as Array<{ start_id: string; end_id: string }>;
  const bounds = pairs.map(pair => [BigInt(pair.primary.interval.startId), BigInt(pair.primary.interval.endId)] as const);
  assert.deepEqual(intervals().map(row => [BigInt(row.start_id), BigInt(row.end_id)]), [[bounds[0]![0], bounds[0]![1]], [bounds[2]![0], bounds[3]![1]]]);

  settle(service, pairs[1]!);
  now.value += HOUR + 1;
  service.runStorageMaintenance();
  assert.deepEqual(intervals().map(row => [BigInt(row.start_id), BigInt(row.end_id)]), [[bounds[0]![0], bounds[3]![1]]], "the gap closes into one interval");
  assert.equal(intervals()[0]!.start_id.length, 20, "bounds are fixed-width decimal");
  db.close();

  for (const table of PER_RANGE_TABLES) assert.equal(count(table), 0, `${table} keeps no rows for settled ranges`);
  const after = service.accountContributionSummary("alice", "camp");
  assert.equal(after.validatedRanges, 4);
  assert.deepEqual(after.recentRanges.map(range => range.status), ["validated", "validated", "validated", "validated"]);
  assert.equal(service.accountContributionSummary("bob", "camp").validatedRanges, 0, "replay accounts do not count primary ranges");
  for (const [start, end] of bounds) assert.ok(isRangeSettled(new Database(path, { readonly: true }), "camp", start, end));
});

test("a late retry for a compacted range gets the accepted-receipt shape and records nothing", context => {
  const { service, now, count } = harness(context);
  const pair = leasePair(service, 0);
  settle(service, pair);
  const submission = { accountId: "alice", submissionId: `s-${pair.primary.jobId}`, assignment: pair.primary, result: resultFor(pair.primary) };
  // Before compaction the tombstone answers the retry.
  assert.equal(service.hasAcceptedSubmission(submission.submissionId), true);
  now.value += HOUR + 1;
  service.runStorageMaintenance();
  assert.equal(service.hasAcceptedSubmission(submission.submissionId), false);
  const receipt = service.submit(submission);
  assert.equal(receipt.settled, true);
  assert.equal(receipt.state, "received");
  assert.equal(receipt.jobId, pair.primary.jobId);
  assert.equal(typeof receipt.result.validation?.report, "string", "the batch route encodes validation from the receipt's result");
  for (const table of ["validation_ranges", "jobs", "submission_receipts", "outbox"]) assert.equal(count(table), 0, table);
  // A retry claiming a different evaluator, or a range that is not settled, is still refused.
  assert.throws(() => service.submit({ ...submission, assignment: { ...pair.primary, evaluator: { ...pair.primary.evaluator, buildId: "other" } } }),
    /stale|evaluator|does not match/);
  const width = BigInt(pair.primary.interval.endId) - BigInt(pair.primary.interval.startId);
  const unsettled = { ...pair.primary, interval: { startId: pair.primary.interval.endId, endId: (BigInt(pair.primary.interval.endId) + width).toString() } };
  assert.throws(() => service.submit({ ...submission, submissionId: "other", assignment: unsettled, result: resultFor(unsettled) }), /stale/);
});

test("the in-progress cap refuses new ranges until compaction frees room, but queued checks are still handed out", context => {
  const { service, now } = harness(context, { maxRangesInProgress: 2 });
  const first = leasePair(service, 0);
  const second = service.requestCandidateRanges({ accountId: "alice", campaignId: "camp", requestId: "p-1", requestedRanges: 1 });
  assert.equal(second.status, "leased");
  assert.deepEqual(service.requestCandidateRanges({ accountId: "alice", campaignId: "camp", requestId: "p-2", requestedRanges: 1 }),
    { status: "waiting", reason: "reservation-limit" });
  // The second range's replay check is existing work, not a new range, so it is still issued.
  const secondReplay = service.requestCandidateRanges({ accountId: "bob", campaignId: "camp", requestId: "r-1", requestedRanges: 1 });
  assert.equal(secondReplay.status, "leased");
  settle(service, first);
  now.value += HOUR + 1;
  service.runStorageMaintenance();
  const third = service.requestCandidateRanges({ accountId: "alice", campaignId: "camp", requestId: "p-3", requestedRanges: 1 });
  assert.equal(third.status, "leased", "compaction freed a slot");
});

test("compaction deletes a finished replay unless the leaderboard or a verified best still uses it", context => {
  const { service, path, now, count } = harness(context);
  const pair = leasePair(service, 0);
  settle(service, pair, true);
  const work = service.claimReplayOne();
  assert.ok(work);
  assert.equal(service.recordReplaySlice(work, { status: "halted", actualScore: "1", steps: "1" }), "replayed");
  assert.equal(count("replay_jobs"), 1);
  now.value += HOUR + 1;
  service.runStorageMaintenance();
  assert.equal(count("validation_ranges"), 0);
  assert.equal(count("replay_jobs"), 1, "the replay behind a verified best and a retained program stays");
  assert.equal(count("leaderboard_programs"), 1);

});

test("a superseded replay is deleted with its witness when its range is compacted", context => {
  const { service, path, now, count } = harness(context);
  settle(service, leasePair(service, 0), true);
  const work = service.claimReplayOne();
  assert.ok(work);
  assert.equal(service.recordReplaySlice(work, { status: "halted", actualScore: "1", steps: "1" }), "replayed");
  assert.equal(count("replay_witnesses"), 1);
  // Stand in for a better find replacing this one: no verified best or retained program refers to the replay any more.
  const db = new Database(path);
  assert.ok(parseRangeId((db.prepare("SELECT claim_range_id FROM replay_jobs").get() as { claim_range_id: string }).claim_range_id),
    "the replay remembers the range that claimed it");
  db.exec("DELETE FROM verified_bests; DELETE FROM leaderboard_program_contributors; DELETE FROM leaderboard_programs;");
  db.close();
  now.value += HOUR + 1;
  const run = service.runStorageMaintenance().find(item => item.task === "range-compaction");
  assert.deepEqual(run?.result, { ranges: 1, replays: 1, batches: 1 });
  assert.equal(count("replay_jobs"), 0);
  assert.equal(count("replay_witnesses"), 0);
});

test("range IDs parse only in the allocator's form", () => {
  assert.deepEqual(parseRangeId("camp:16:32"), { campaignId: "camp", startId: 16n, endId: 32n });
  assert.deepEqual(parseRangeId("a:b:0:5"), { campaignId: "a:b", startId: 0n, endId: 5n });
  for (const id of ["r1", "camp:5:5", "camp:x:9", "camp:01:9"]) assert.equal(parseRangeId(id), undefined, id);
});
