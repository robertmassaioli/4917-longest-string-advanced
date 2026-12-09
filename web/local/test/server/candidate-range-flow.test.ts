import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { CANDIDATE_RANGE_SIZE, type AssignedInterval } from "../../../../shared/domain.ts";
import type { ApplicationPort } from "../../../../coordinator/core/application-port.ts";
import { hashUnitResult, LocalDomainService } from "../../src/server/local-service.ts";

const RANGE = CANDIDATE_RANGE_SIZE;
const rangeCount = (count: number) => (RANGE * BigInt(count)).toString();

interface Fixture {
  app: ApplicationPort;
  service: LocalDomainService;
  now: { value: number };
}

async function fixture(context: TestContext, allowance = rangeCount(2)): Promise<Fixture> {
  const directory = await mkdtemp(join(tmpdir(), "proposal18-range-flow-"));
  const now = { value: 1_800_000_000_000 };
  let sequence = 0;
  const service = new LocalDomainService(join(directory, "campaign.sqlite"), {
    clock: () => now.value,
    idFactory: () => `flow-${++sequence}`,
  });
  context.after(() => {
    service.close();
    return rm(directory, { recursive: true, force: true });
  });
  await service.ensureCampaign({
    campaignId: "campaign-flow",
    length: 16,
    evaluator: { semanticsRevision: "flow-v1", buildId: "flow-test" },
  });
  await service.createGuestSession(createHash("sha256").update("flow-token").digest("hex"), "guest-flow");
  await service.createRun({ runId: "run-flow", guestId: "guest-flow", campaignId: "campaign-flow", candidateAllowance: allowance });
  return { app: service, service, now };
}

async function lease(app: ApplicationPort, requestId: string, leaseDurationMs?: number): Promise<AssignedInterval> {
  const outcome = leaseDurationMs === undefined
    ? await app.requestCandidateRanges({ runId: "run-flow", requestId, requestedRanges: 1 })
    : await app.leaseOutcome({ runId: "run-flow", requestId, requestedCandidates: RANGE.toString(), requestedRanges: 1, leaseDurationMs });
  assert.equal(outcome.status, "leased");
  if (outcome.status !== "leased") throw new Error(`expected lease, got ${outcome.status}`);
  return outcome.assignment;
}

function resultFor(assignment: AssignedInterval) {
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

function contentHash(result: unknown, assignment: AssignedInterval): string {
  return hashUnitResult(result, assignment);
}

async function rejects(action: () => unknown | Promise<unknown>, pattern: RegExp): Promise<void> {
  let caught: unknown;
  try { await action(); } catch (error) { caught = error; }
  assert.ok(caught instanceof Error, "expected the operation to reject");
  assert.match(caught.message, pattern);
}

test("the application port assigns exactly one complete candidate range", async context => {
  const { app, now } = await fixture(context);
  const assignment = await lease(app, "one-range");

  assert.equal(BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId), RANGE);
  assert.equal(BigInt(assignment.interval.startId) % RANGE, 0n);
  assert.equal(Date.parse(assignment.lease.expiresAt), now.value + 86_400_000);
  assert.equal((await app.runStatus("run-flow")).outstandingLeases.length, 1);
});

test("an invalid individual result leaves its assignment available for a corrected submission", async context => {
  const { app } = await fixture(context);
  const assignment = await lease(app, "correctable-result");
  const invalidResult = { ...resultFor(assignment), outcomes: { halted: "0", cycled: "0", pruned: "0", errors: "1" } };

  await rejects(() => app.submit({ submissionId: "invalid-result", assignment, result: invalidResult,
    contentHash: "0".repeat(64) }), /exactly cover|errors block/);
  assert.equal((await app.runStatus("run-flow")).outstandingLeases.length, 1);
  assert.equal((await app.listRunReceipts("run-flow")).items.length, 0);

  const validResult = resultFor(assignment);
  const receipt = await app.submit({ submissionId: "corrected-result", assignment, result: validResult,
    contentHash: contentHash(validResult, assignment) });
  assert.equal(receipt.state, "received");
});

test("an on-time submission closes the lease and persists a receipt", async context => {
  const { app } = await fixture(context);
  const assignment = await lease(app, "on-time");
  const result = resultFor(assignment);
  const receipt = await app.submit({ submissionId: "on-time-result", assignment, result,
    contentHash: contentHash(result, assignment) });

  assert.equal(receipt.validation, "pending");
  assert.equal((await app.runStatus("run-flow")).outstandingLeases.length, 0);
  assert.deepEqual((await app.listRunReceipts("run-flow")).items.map(item => item.submissionId), ["on-time-result"]);
});

test("expiry permits a new generation and rejects the expired generation as no submission", async context => {
  const { app, now } = await fixture(context, rangeCount(1));
  const expired = await lease(app, "will-expire", 5);
  const staleResult = resultFor(expired);
  now.value += 6;

  await rejects(() => app.submit({ submissionId: "late-result", assignment: expired, result: staleResult,
    contentHash: contentHash(staleResult, expired) }), /expired|stale/);
  assert.equal((await app.listRunReceipts("run-flow")).items.length, 0);

  const reassigned = await lease(app, "fresh-generation");
  assert.equal(reassigned.interval.startId, expired.interval.startId);
  assert.equal(reassigned.interval.endId, expired.interval.endId);
  assert.ok(BigInt(reassigned.lease.generation) > BigInt(expired.lease.generation));
});

test("a timely receipt does not expire while later ingestion waits", async context => {
  const { app, service, now } = await fixture(context);
  const assignment = await lease(app, "received-before-expiry", 5);
  const result = resultFor(assignment);
  await app.submit({ submissionId: "received-before-expiry-result", assignment, result,
    contentHash: contentHash(result, assignment) });
  now.value += 6;

  const nextAssignment = await lease(app, "next-range");
  assert.notEqual(nextAssignment.interval.startId, assignment.interval.startId);
  assert.equal((await app.listRunReceipts("run-flow")).items.length, 1);
  assert.equal(service.ingestOne("received-before-expiry-result").intervalReported, true);
  assert.equal((await app.listRunReceipts("run-flow")).items.length, 1);
});
