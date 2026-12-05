import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { UINT64_EXCLUSIVE_END, type AssignedInterval } from "../shared/domain.ts";
import { hashUnitResult, LocalDomainService } from "./local-service.ts";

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
  assert.equal(newAssignment.jobId, oldAssignment.jobId);
  assert.equal(newAssignment.lease.generation, "2");

  assert.throws(() => service.submit({
    submissionId: "stale-submission",
    assignment: oldAssignment,
    result: staleResult,
    contentHash: hashUnitResult(staleResult, oldAssignment),
  }), /stale/);
  assert.deepEqual(service.lease({ runId: "run-1", requestId: "first", requestedCandidates: "1", leaseDurationMs: 5 }), oldAssignment);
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
