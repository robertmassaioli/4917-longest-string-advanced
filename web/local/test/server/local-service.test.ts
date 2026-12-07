import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { UINT64_EXCLUSIVE_END, type AssignedInterval } from "../../../../shared/domain.ts";
import { hashUnitResult, LocalDomainService } from "../../src/server/local-service.ts";

interface Harness {
  directory: string;
  databasePath: string;
  services: LocalDomainService[];
  now: { value: number };
  makeService(): LocalDomainService;
}

async function harness(context: TestContext): Promise<Harness> {
  const directory = await mkdtemp(join(tmpdir(), "proposal18-local-"));
  const now = { value: 1_800_000_000_000 };
  let id = 0;
  const services: LocalDomainService[] = [];
  const databasePath = join(directory, "campaign.sqlite");
  const makeService = () => {
    const service = new LocalDomainService(databasePath, {
      clock: () => now.value,
      idFactory: () => `generated-${++id}`,
    });
    services.push(service);
    return service;
  };
  context.after(() => {
    for (const service of services) {
      try { service.close(); } catch { /* already closed during reopen coverage */ }
    }
    return rm(directory, { recursive: true, force: true });
  });
  return { directory, databasePath, services, now, makeService };
}

function setup(service: LocalDomainService, length = 2, allowance = "100") {
  service.createCampaign({
    campaignId: "campaign-1",
    length,
    evaluator: { semanticsRevision: "machine-1", buildId: "build-1" },
  });
  const guest = service.createGuest("guest-1");
  const run = service.createRun({ runId: "run-1", guestId: guest.guestId, campaignId: "campaign-1", candidateAllowance: allowance });
  return { guest, run };
}

function reportFor(assignment: AssignedInterval) {
  const width = BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId);
  return {
    protocolVersion: 1,
    kind: "unit-result",
    jobId: assignment.jobId,
    campaignId: assignment.campaignId,
    runId: assignment.runId,
    length: assignment.length,
    interval: assignment.interval,
    leaseGeneration: assignment.lease.generation,
    evaluator: assignment.evaluator,
    outcomes: { halted: "0", cycled: width.toString(), pruned: "0", errors: "0" },
    bestScore: null,
    winners: [],
  };
}

test("run creation is inert and a 100-ID allowance clips a larger lease request", async context => {
  const h = await harness(context);
  const service = h.makeService();
  const { run } = setup(service);
  assert.equal(run.state, "created");
  assert.equal(run.allocatedCandidates, "0");
  assert.deepEqual(service.getRun("run-1"), run);

  const uncapped = service.createRun({ runId: "run-uncapped", guestId: "guest-1", campaignId: "campaign-1" });
  assert.equal(uncapped.candidateAllowance, "256");
  assert.deepEqual(uncapped.stopCondition, { kind: "manual" });

  const assignment = service.lease({ runId: "run-1", requestId: "lease-1", requestedCandidates: "1000", leaseDurationMs: 60_000 });
  assert.ok(assignment);
  assert.deepEqual(assignment.interval, { startId: "0", endId: "100" });
  assert.equal(service.getRun("run-1")?.allocatedCandidates, "100");
  assert.equal(service.lease({ runId: "run-1", requestId: "lease-2", requestedCandidates: "1", leaseDurationMs: 60_000 }), null);
});

test("stable request IDs return the same lease; separate connections allocate disjoint clipped ranges", async context => {
  const h = await harness(context);
  const first = h.makeService();
  setup(first, 2, "100");
  const second = h.makeService();
  const leaseInput = { runId: "run-1", requestId: "same-request", requestedCandidates: "70", leaseDurationMs: 60_000 };
  const a = first.lease(leaseInput);
  assert.ok(a);
  h.now.value += 1;
  assert.deepEqual(second.lease(leaseInput), a);

  const b = second.lease({ ...leaseInput, requestId: "next-request" });
  assert.ok(b);
  assert.deepEqual([a.interval.startId, a.interval.endId, b.interval.startId, b.interval.endId], ["0", "70", "70", "100"]);
  assert.ok(BigInt(a.interval.endId) <= BigInt(b.interval.startId));
  assert.equal(first.getRun("run-1")?.allocatedCandidates, "100");
});

test("expired lease reissue increments generation and rejects the stale generation", async context => {
  const h = await harness(context);
  const service = h.makeService();
  setup(service, 1, "2");
  const oldAssignment = service.lease({ runId: "run-1", requestId: "first", requestedCandidates: "1", leaseDurationMs: 5 });
  assert.ok(oldAssignment);
  h.now.value += 6;
  const staleResult = reportFor(oldAssignment);
  assert.throws(() => service.submit({
    submissionId: "expired-before-reclaim",
    assignment: oldAssignment,
    result: staleResult,
    contentHash: hashUnitResult(staleResult, oldAssignment),
  }), /expired/);

  const newAssignment = service.lease({ runId: "run-1", requestId: "retry", requestedCandidates: "1", leaseDurationMs: 60_000 });
  assert.ok(newAssignment);
  assert.notEqual(newAssignment.jobId, oldAssignment.jobId);
  assert.deepEqual(newAssignment.interval, oldAssignment.interval);
  assert.ok(BigInt(newAssignment.lease.generation) > BigInt(oldAssignment.lease.generation));

  assert.throws(() => service.submit({
    submissionId: "stale-submission",
    assignment: oldAssignment,
    result: staleResult,
    contentHash: hashUnitResult(staleResult, oldAssignment),
  }), /stale/);
  assert.deepEqual(service.leaseOutcome({ runId: "run-1", requestId: "first", requestedCandidates: "1", leaseDurationMs: 5 }),
    { status: "waiting" });
});

test("exact 100-ID allowance splits into one-ID leases without overlap", async context => {
  const h = await harness(context);
  const service = h.makeService();
  setup(service, 2, "100");
  const intervals: Array<[bigint, bigint]> = [];
  for (let i = 0; i < 100; i += 1) {
    const assignment = service.lease({ runId: "run-1", requestId: `tiny-${i}`, requestedCandidates: "1", leaseDurationMs: 60_000 });
    assert.ok(assignment);
    intervals.push([BigInt(assignment.interval.startId), BigInt(assignment.interval.endId)]);
  }
  intervals.sort((a, b) => a[0] < b[0] ? -1 : 1);
  assert.deepEqual(intervals[0], [0n, 1n]);
  assert.deepEqual(intervals[99], [99n, 100n]);
  for (let i = 1; i < intervals.length; i += 1) assert.equal(intervals[i - 1]![1], intervals[i]![0]);
  assert.deepEqual(service.leaseOutcome({ runId: "run-1", requestId: "one-too-many", requestedCandidates: "1", leaseDurationMs: 60_000 }),
    { status: "waiting" });
  assert.equal(service.runStatus("run-1").outstandingLeases.length, 100);
});

test("stop returns work in bounded pages and maintenance drains remaining lease fragments", async context => {
  const h = await harness(context);
  const service = h.makeService();
  setup(service, 3, "300");
  for (let index = 0; index < 300; index++) {
    const lease = service.lease({ runId: "run-1", requestId: `page-lease-${index}`, requestedCandidates: "1", leaseDurationMs: 60_000 });
    assert.ok(lease);
  }

  const stopped = service.stopRun("run-1");
  assert.equal(stopped.state, "stopped");
  assert.equal(stopped.allocatedCandidates, "44", "stop returns at most two bounded chunks including its status projection");
  let returned = 0;
  for (let page = 0; page < 10; page++) {
    const count = service.sweepExpiredRuns(10);
    assert.ok(count <= 10, "one maintenance call cannot return more jobs than its page cap");
    returned += count;
    if (count === 0) break;
  }
  assert.equal(returned, 44);
  assert.equal(service.getRun("run-1")?.allocatedCandidates, "0");
  assert.equal(service.runStatus("run-1").outstandingLeases.length, 0);

  const retryRun = service.createRun({ runId: "retry-after-pages", guestId: "guest-1", campaignId: "campaign-1", candidateAllowance: "300" });
  assert.equal(retryRun.allocatedCandidates, "0");
  const seen = new Set<string>();
  for (let index = 0; index < 300; index++) {
    const lease = service.lease({ runId: "retry-after-pages", requestId: `reclaim-${index}`, requestedCandidates: "1", leaseDurationMs: 60_000 });
    assert.ok(lease);
    const id = lease.interval.startId;
    assert.equal(seen.has(id), false, `candidate ${id} was returned more than once`);
    seen.add(id);
  }
  assert.equal(seen.size, 300);
});

test("expired runs transition immediately while unfinished leases drain in indexed pages", async context => {
  const h = await harness(context);
  const service = h.makeService();
  setup(service, 3, "300");
  for (let index = 0; index < 300; index++) {
    assert.ok(service.lease({ runId: "run-1", requestId: `expiry-lease-${index}`, requestedCandidates: "1", leaseDurationMs: 60_000 }));
  }
  h.now.value += 10;
  const expired = service.createRun({ runId: "timed-run", guestId: "guest-1", campaignId: "campaign-1", candidateAllowance: "300",
    stopCondition: { kind: "deadline", deadlineAt: new Date(h.now.value + 5).toISOString() } });
  assert.equal(expired.state, "created");
  for (let index = 0; index < 300; index++) {
    assert.ok(service.lease({ runId: "timed-run", requestId: `timed-lease-${index}`, requestedCandidates: "1", leaseDurationMs: 60_000 }));
  }
  h.now.value += 5;
  assert.equal(service.getRun("timed-run")?.state, "expired");
  assert.equal(service.leaseOutcome({ runId: "timed-run", requestId: "late", requestedCandidates: "1", leaseDurationMs: 60_000 }).status, "expired");
  let pages = 0;
  while (service.sweepExpiredRuns(16) > 0) pages++;
  assert.ok(pages >= 10, "each sweep drains only a bounded number of outstanding fragments");
  assert.equal(service.getRun("timed-run")?.allocatedCandidates, "0");
  assert.equal(service.runStatus("timed-run").outstandingLeases.length, 0);
});

test("pause retains outstanding work and request IDs are gated by current run state", async context => {
  const h = await harness(context);
  const service = h.makeService();
  setup(service, 2, "4");
  const input = { runId: "run-1", requestId: "pause-stable", requestedCandidates: "2", leaseDurationMs: 60_000 };
  const assignment = service.lease(input);
  assert.ok(assignment);
  assert.equal(service.pauseRun("run-1").state, "paused");
  assert.deepEqual(service.leaseOutcome(input), { status: "paused" });
  assert.equal(service.runStatus("run-1").outstandingCandidates, "2");
  assert.equal(service.resumeRun("run-1").state, "active");
  assert.deepEqual(service.lease(input), assignment);
  assert.equal(service.getRun("run-1")?.allocatedCandidates, "2");
});

test("stop returns unsubmitted leases to ready inventory with a new fenced assignment", async context => {
  const h = await harness(context);
  const service = h.makeService();
  setup(service, 2, "4");
  const old = service.lease({ runId: "run-1", requestId: "stopped-work", requestedCandidates: "2", leaseDurationMs: 60_000 });
  assert.ok(old);
  const alreadyCompleted = service.lease({ runId: "run-1", requestId: "received-work", requestedCandidates: "2", leaseDurationMs: 60_000 });
  assert.ok(alreadyCompleted);
  const receivedResult = reportFor(alreadyCompleted);
  const receivedReceipt = service.submit({ submissionId: "received-before-stop", assignment: alreadyCompleted,
    result: receivedResult, contentHash: hashUnitResult(receivedResult, alreadyCompleted) });
  const stopped = service.stopRun("run-1");
  assert.equal(stopped.state, "stopped");
  assert.equal(stopped.allocatedCandidates, "2");
  assert.equal(service.getReceipt("received-before-stop")?.contentHash, receivedReceipt.contentHash);
  assert.deepEqual(service.submit({ submissionId: "received-before-stop", assignment: alreadyCompleted,
    result: receivedResult, contentHash: receivedReceipt.contentHash }), receivedReceipt);
  assert.equal(service.runStatus("run-1").submittedCandidates, "2");
  assert.deepEqual({ units: service.runStatus("run-1").outstandingUnits,
    candidates: service.runStatus("run-1").outstandingCandidates }, { units: 0, candidates: "0" });
  assert.equal(service.ingestOne("received-before-stop").intervalReported, true);
  assert.deepEqual(service.leaseOutcome({ runId: "run-1", requestId: "another", requestedCandidates: "1", leaseDurationMs: 60_000 }),
    { status: "stopped" });
  const guest = service.createGuest("guest-2");
  service.createRun({ runId: "run-2", guestId: guest.guestId, campaignId: "campaign-1", candidateAllowance: "2" });
  const reassigned = service.lease({ runId: "run-2", requestId: "reassigned", requestedCandidates: "2", leaseDurationMs: 60_000 });
  assert.ok(reassigned);
  assert.deepEqual(reassigned.interval, old.interval);
  assert.notEqual(reassigned.jobId, old.jobId);
  assert.ok(BigInt(reassigned.lease.generation) > BigInt(old.lease.generation));
  const stale = reportFor(old);
  assert.throws(() => service.submit({ submissionId: "stale-after-stop", assignment: old, result: stale,
    contentHash: hashUnitResult(stale, old) }), /stopped|stale/);
});

test("duration expiry returns unfinished work and blocks even an idempotent lease request", async context => {
  const h = await harness(context);
  const service = h.makeService();
  service.createCampaign({ campaignId: "campaign-1", length: 2, evaluator: { semanticsRevision: "machine-1", buildId: "build-1" } });
  const guest = service.createGuest("guest-1");
  service.createRun({ runId: "run-1", guestId: guest.guestId, campaignId: "campaign-1", candidateAllowance: "2",
    stopCondition: { kind: "duration", durationMs: 10 } });
  const old = service.lease({ runId: "run-1", requestId: "expiring", requestedCandidates: "2", leaseDurationMs: 60_000 });
  assert.ok(old);
  h.now.value += 10;
  assert.equal(service.getRun("run-1")?.state, "expired");
  assert.equal(service.getRun("run-1")?.allocatedCandidates, "0");
  assert.deepEqual(service.leaseOutcome({ runId: "run-1", requestId: "expiring", requestedCandidates: "2", leaseDurationMs: 60_000 }),
    { status: "expired" });
  const guest2 = service.createGuest("guest-2");
  service.createRun({ runId: "run-2", guestId: guest2.guestId, campaignId: "campaign-1", candidateAllowance: "2" });
  const reassigned = service.lease({ runId: "run-2", requestId: "after-expiry", requestedCandidates: "2", leaseDurationMs: 60_000 });
  assert.ok(reassigned);
  assert.deepEqual(reassigned.interval, old.interval);
  assert.ok(BigInt(reassigned.lease.generation) > BigInt(old.lease.generation));
});

test("a count-limited run becomes completed only after its assigned work is received", async context => {
  const h = await harness(context);
  const service = h.makeService();
  setup(service, 1, "1");
  const assignment = service.lease({ runId: "run-1", requestId: "last-count", requestedCandidates: "1", leaseDurationMs: 60_000 });
  assert.ok(assignment);
  assert.equal(service.getRun("run-1")?.state, "active");
  const result = reportFor(assignment);
  service.submit({ submissionId: "count-complete", assignment, result,
    contentHash: hashUnitResult(result, assignment) });
  assert.equal(service.getRun("run-1")?.state, "completed");
  assert.deepEqual(service.leaseOutcome({ runId: "run-1", requestId: "last-count", requestedCandidates: "1", leaseDurationMs: 60_000 }),
    { status: "exhausted" });
});

test("submission is idempotent by hash and conflicting content is rejected", async context => {
  const h = await harness(context);
  const service = h.makeService();
  setup(service, 1, "1");
  const assignment = service.lease({ runId: "run-1", requestId: "lease", requestedCandidates: "1", leaseDurationMs: 60_000 });
  assert.ok(assignment);
  const result = reportFor(assignment);
  const contentHash = hashUnitResult(result, assignment);
  const input = { submissionId: "submission-1", assignment, result, contentHash };
  const first = service.submit(input);
  assert.equal(first.state, "received");
  assert.equal(first.validation, "pending");
  assert.deepEqual(service.submit(input), first);
  assert.equal(service.pendingOutbox().length, 1);

  const conflictingResult = {
    ...result,
    outcomes: { halted: "1", cycled: "0", pruned: "0", errors: "0" },
    bestScore: "0",
    winners: [{ id: assignment.interval.startId, score: "0" }],
  };
  const conflictingHash = hashUnitResult(conflictingResult, assignment);
  assert.notEqual(conflictingHash, contentHash);
  assert.throws(() => service.submit({ ...input, result: conflictingResult, contentHash: conflictingHash }), /conflicting/);
  assert.equal(service.pendingOutbox().length, 1);
});

test("receipt and ingestion outbox survive closing and reopening SQLite", async context => {
  const h = await harness(context);
  const service = h.makeService();
  setup(service, 1, "1");
  const assignment = service.lease({ runId: "run-1", requestId: "lease", requestedCandidates: "1", leaseDurationMs: 60_000 });
  assert.ok(assignment);
  const result = reportFor(assignment);
  const receipt = service.submit({
    submissionId: "durable-submission",
    assignment,
    result,
    contentHash: hashUnitResult(result, assignment),
  });
  service.close();

  const reopened = h.makeService();
  assert.deepEqual(reopened.getReceipt("durable-submission"), receipt);
  assert.deepEqual(reopened.pendingOutbox(), [{
    outboxId: "ingest:durable-submission",
    kind: "ingest-submission",
    payload: { submissionId: "durable-submission", jobId: assignment.jobId },
  }]);
});

test("length-16 leases preserve 2^64 as the exclusive end and clip exactly", async context => {
  const h = await harness(context);
  const service = h.makeService();
  setup(service, 16, UINT64_EXCLUSIVE_END.toString());
  const first = service.lease({
    runId: "run-1", requestId: "large-1", requestedCandidates: "18446744073709551615", leaseDurationMs: 60_000,
  });
  assert.ok(first);
  assert.deepEqual(first.interval, { startId: "0", endId: "18446744073709551615" });
  const last = service.lease({ runId: "run-1", requestId: "large-last", requestedCandidates: "1", leaseDurationMs: 60_000 });
  assert.ok(last);
  assert.deepEqual(last.interval, { startId: "18446744073709551615", endId: "18446744073709551616" });
  assert.equal(service.getRun("run-1")?.allocatedCandidates, UINT64_EXCLUSIVE_END.toString());
});

test("counter migration backfills existing reservations without revoking their leases", async context => {
  const f = await harness(context);
  const service = f.makeService();
  service.createCampaign({ campaignId: "campaign-1", length: 2, evaluator: { semanticsRevision: "sem-1", buildId: "build-1" } });
  const guest = service.createGuest("guest-migration");
  service.createRun({ runId: "run-migration", guestId: guest.guestId, campaignId: "campaign-1", candidateAllowance: "4" });
  const request = { runId: "run-migration", requestId: "pre-migration-lease", requestedCandidates: "2", leaseDurationMs: 60_000 };
  const original = service.lease(request);
  assert.ok(original);
  assert.deepEqual(service.runStatus("run-migration").outstandingCandidates, "2");
  service.close();

  const legacyDatabase = new Database(f.databasePath);
  legacyDatabase.exec("ALTER TABLE run_lifecycle DROP COLUMN outstanding_candidates; ALTER TABLE run_lifecycle DROP COLUMN outstanding_units;");
  legacyDatabase.close();

  const migrated = f.makeService();
  assert.deepEqual(migrated.runStatus("run-migration").outstandingLeases.map(item => item.jobId), [original.jobId]);
  assert.equal(migrated.runStatus("run-migration").outstandingUnits, 1);
  assert.equal(migrated.runStatus("run-migration").outstandingCandidates, "2");
  assert.deepEqual(migrated.lease(request), original);
});
