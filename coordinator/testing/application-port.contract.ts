import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import {
  canonicalUnitResultBytes,
  parseCanonicalUnitResult,
  type AssignedInterval,
  type CanonicalUnitResult,
} from "../../shared/domain.ts";
import type { ApplicationPort, Awaitable, Campaign, Run, RunStopCondition } from "../core/contracts.ts";

export interface ApplicationPortContractFixture {
  port: ApplicationPort;
  ensureCampaign(campaign: Campaign): Awaitable<Campaign>;
  advanceClock(milliseconds: number): void;
  close(): Awaitable<void>;
}

export type ApplicationPortContractFactory = () => Awaitable<ApplicationPortContractFixture>;

function resultFor(assignment: AssignedInterval, mode: "pruned" | "halted" = "pruned"): Omit<CanonicalUnitResult, "validation"> {
  const count = (BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId)).toString();
  const isPruned = mode === "pruned";
  const canonical = parseCanonicalUnitResult({
    protocolVersion: assignment.protocolVersion,
    kind: "unit-result",
    jobId: assignment.jobId,
    campaignId: assignment.campaignId,
    runId: assignment.runId,
    length: assignment.length,
    interval: assignment.interval,
    leaseGeneration: assignment.lease.generation,
    evaluator: assignment.evaluator,
    outcomes: { halted: isPruned ? "0" : count, cycled: "0", pruned: isPruned ? count : "0", errors: "0" },
    bestScore: isPruned ? null : "0",
    winners: isPruned ? [] : Array.from({ length: Number(count) }, (_, offset) => ({
      id: (BigInt(assignment.interval.startId) + BigInt(offset)).toString(), score: "0",
    })),
  }, assignment);
  const { validation: _validation, ...workerReport } = canonical;
  return workerReport;
}

function contentHash(result: unknown, assignment: AssignedInterval): string {
  const canonical = parseCanonicalUnitResult(result, assignment);
  return createHash("sha256").update(canonicalUnitResultBytes(canonical), "utf8").digest("hex");
}

async function rejects(action: () => Awaitable<unknown>, pattern: RegExp): Promise<void> {
  let caught: unknown;
  try { await action(); } catch (error) { caught = error; }
  assert.ok(caught instanceof Error, "expected the operation to reject");
  assert.match(caught.message, pattern);
}

function campaign(campaignId: string, length = 2): Campaign {
  return { campaignId, length, evaluator: { semanticsRevision: "contract-v1", buildId: "contract-test" } };
}

async function newRun(
  fixture: ApplicationPortContractFixture,
  campaignId: string,
  runId: string,
  candidateAllowance: string,
  stopCondition: RunStopCondition = { kind: "count" },
): Promise<Run> {
  const tokenHash = createHash("sha256").update(`token-${runId}`, "utf8").digest("hex");
  const guest = await fixture.port.createGuestSession(tokenHash, `guest-${runId}`);
  await fixture.ensureCampaign(campaign(campaignId));
  return await fixture.port.createRun({ runId, guestId: guest.guestId, campaignId, candidateAllowance, stopCondition });
}

async function withFixture(factory: ApplicationPortContractFactory, action: (fixture: ApplicationPortContractFixture) => Promise<void>): Promise<void> {
  const fixture = await factory();
  try { await action(fixture); } finally { await fixture.close(); }
}

/** Register the behavior tests every coordinator adapter must satisfy. */
export function registerApplicationPortContract(name: string, factory: ApplicationPortContractFactory): void {
  describe(`${name} ApplicationPort contract`, () => {
    it("creates an inert run and exposes exact length-16 exclusive-end leases", async () => withFixture(factory, async fixture => {
      const created = await newRun(fixture, "campaign-inert", "run-inert", "4");
      assert.equal(created.state, "created");
      assert.equal(created.allocatedCandidates, "0");
      const emptyStatus = await fixture.port.runStatus(created.runId);
      assert.equal(emptyStatus.outstandingCandidates, "0");
      assert.deepEqual(emptyStatus.outstandingLeases, []);

      const wideGuest = await fixture.port.createGuestSession("b".repeat(64), "guest-wide");
      await fixture.ensureCampaign(campaign("campaign-u64", 16));
      await fixture.port.createRun({ runId: "run-u64", guestId: wideGuest.guestId, campaignId: "campaign-u64",
        candidateAllowance: "18446744073709551616" });
      const outcome = await fixture.port.leaseOutcome({ runId: "run-u64", requestId: "full-space",
        requestedCandidates: "18446744073709551616", leaseDurationMs: 1000 });
      assert.equal(outcome.status, "leased");
      if (outcome.status !== "leased") return;
      assert.deepEqual(outcome.assignment.interval, { startId: "0", endId: "18446744073709551616" });
    }));

    it("keeps request IDs stable and fences expired generations and duplicate receipts", async () => withFixture(factory, async fixture => {
      await newRun(fixture, "campaign-fence", "run-fence", "4");
      const request = { runId: "run-fence", requestId: "stable-request", requestedCandidates: "2", leaseDurationMs: 1000 };
      const first = await fixture.port.leaseOutcome(request);
      const replayed = await fixture.port.leaseOutcome(request);
      assert.equal(first.status, "leased");
      assert.equal(replayed.status, "leased");
      if (first.status !== "leased" || replayed.status !== "leased") return;
      assert.deepEqual(replayed.assignment, first.assignment);

      fixture.advanceClock(1001);
      const reassigned = await fixture.port.leaseOutcome({ ...request, requestId: "replacement-request" });
      assert.equal(reassigned.status, "leased");
      if (reassigned.status !== "leased") return;
      assert.deepEqual(reassigned.assignment.interval, first.assignment.interval);
      assert.ok(BigInt(reassigned.assignment.lease.generation) > BigInt(first.assignment.lease.generation));

      const staleResult = resultFor(first.assignment);
      await rejects(() => fixture.port.submit({ submissionId: "stale", assignment: first.assignment,
        result: staleResult, contentHash: contentHash(staleResult, first.assignment) }), /stale|expired/i);

      const result = resultFor(reassigned.assignment);
      const payload = { submissionId: "receipt-one", assignment: reassigned.assignment,
        result, contentHash: contentHash(result, reassigned.assignment) };
      const received = await fixture.port.submit(payload);
      const duplicate = await fixture.port.submit(payload);
      assert.deepEqual(duplicate, received);
      assert.equal(received.validation, "pending");
      assert.equal((await fixture.port.listRunReceipts("run-fence")).length, 1);
      assert.equal((await fixture.port.listRunEvidence("run-fence"))[0]?.assurance, "unselected");

      const conflictingResult = resultFor(reassigned.assignment, "halted");
      await rejects(() => fixture.port.submit({ ...payload, result: conflictingResult,
        contentHash: contentHash(conflictingResult, reassigned.assignment) }), /conflict/i);
    }));

    it("gates leases through pause, resume, stop and duration expiry", async () => withFixture(factory, async fixture => {
      await newRun(fixture, "campaign-life", "run-life", "4", { kind: "manual" });
      const request = { runId: "run-life", requestId: "life-request", requestedCandidates: "2", leaseDurationMs: 5000 };
      const initial = await fixture.port.leaseOutcome(request);
      assert.equal(initial.status, "leased");
      if (initial.status !== "leased") return;

      const paused = await fixture.port.pauseRun("run-life");
      assert.equal(paused.state, "paused");
      assert.deepEqual(await fixture.port.leaseOutcome(request), { status: "paused" });
      const resumed = await fixture.port.resumeRun("run-life");
      assert.equal(resumed.state, "active");
      const same = await fixture.port.leaseOutcome(request);
      assert.equal(same.status, "leased");
      if (same.status !== "leased") return;
      assert.deepEqual(same.assignment, initial.assignment);

      const stopped = await fixture.port.stopRun("run-life");
      assert.equal(stopped.state, "stopped");
      assert.deepEqual(await fixture.port.leaseOutcome(request), { status: "stopped" });
      await newRun(fixture, "campaign-life", "run-reissue", "2", { kind: "count" });
      const reissued = await fixture.port.leaseOutcome({ ...request, runId: "run-reissue", requestId: "reissued" });
      assert.equal(reissued.status, "leased");
      if (reissued.status !== "leased") return;
      assert.deepEqual(reissued.assignment.interval, initial.assignment.interval);
      assert.ok(BigInt(reissued.assignment.lease.generation) > BigInt(initial.assignment.lease.generation));

      const duration = await newRun(fixture, "campaign-expiry", "run-expiry", "2", { kind: "duration", durationMs: 50 });
      assert.equal(duration.state, "created");
      fixture.advanceClock(51);
      assert.equal((await fixture.port.getRun("run-expiry"))?.state, "expired");
      assert.deepEqual(await fixture.port.leaseOutcome({ ...request, runId: "run-expiry", requestId: "after-expiry" }),
        { status: "expired" });
    }));
  });
}
