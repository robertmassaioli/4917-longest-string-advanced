import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import {
  CANDIDATE_RANGE_SIZE,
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
  const winnerId = assignment.interval.startId;
  const wire = {
    protocolVersion: assignment.protocolVersion,
    kind: "unit-result",
    jobId: assignment.jobId,
    campaignId: assignment.campaignId,
    runId: assignment.runId,
    length: assignment.length,
    interval: assignment.interval,
    leaseGeneration: assignment.lease.generation,
    evaluator: assignment.evaluator,
    outcomes: { halted: isPruned ? "0" : "1", cycled: isPruned ? "0" : (BigInt(count) - 1n).toString(),
      pruned: isPruned ? count : "0", errors: "0" },
    bestScore: isPruned ? null : "0",
    winners: isPruned ? [] : [{ id: winnerId, score: "0" }],
  };
  const canonical = parseCanonicalUnitResult(wire, assignment);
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

const rangeSize = CANDIDATE_RANGE_SIZE.toString();
const ranges = (count: number) => (CANDIDATE_RANGE_SIZE * BigInt(count)).toString();

async function newRun(
  fixture: ApplicationPortContractFixture,
  campaignId: string,
  runId: string,
  candidateAllowance: string,
  stopCondition: RunStopCondition = { kind: "count" },
  campaignLength = 2,
): Promise<Run> {
  const tokenHash = createHash("sha256").update(`token-${runId}`, "utf8").digest("hex");
  const guest = await fixture.port.createGuestSession(tokenHash, `guest-${runId}`);
  await fixture.ensureCampaign(campaign(campaignId, campaignLength));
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
      const outcome = await fixture.port.leaseOutcome({ runId: "run-u64", requestId: "full-range",
        requestedCandidates: rangeSize, leaseDurationMs: 1000 });
      assert.equal(outcome.status, "leased");
      if (outcome.status !== "leased") return;
      assert.equal(BigInt(outcome.assignment.interval.endId) - BigInt(outcome.assignment.interval.startId), CANDIDATE_RANGE_SIZE);
      assert.ok(BigInt(outcome.assignment.interval.endId) <= 1n << 64n);
    }));

    it("pages current outstanding leases with a run-bound cursor and exact counters", async () => withFixture(factory, async fixture => {
      await newRun(fixture, "campaign-status-pages", "run-status-pages", ranges(5), undefined, 16);
      for (let index = 0; index < 5; index++) {
        const outcome = await fixture.port.leaseOutcome({ runId: "run-status-pages", requestId: `page-${index}`,
          requestedCandidates: rangeSize, leaseDurationMs: 60_000 });
        assert.equal(outcome.status, "leased");
      }
      const page1 = await fixture.port.runStatus("run-status-pages", { limit: 2 });
      assert.equal(page1.outstandingLeases.length, 2);
      assert.ok(page1.nextCursor);
      await rejects(() => fixture.port.runStatus("some-other-run", { limit: 2, cursor: page1.nextCursor! }), /cursor|run/i);
      const page2 = await fixture.port.runStatus("run-status-pages", { limit: 2, cursor: page1.nextCursor! });
      assert.equal(page2.outstandingLeases.length, 2);
      assert.ok(page2.nextCursor);
      const page3 = await fixture.port.runStatus("run-status-pages", { limit: 2, cursor: page2.nextCursor! });
      assert.equal(page3.outstandingLeases.length, 1);
      assert.equal(page3.nextCursor, null);
      const ids = [...page1.outstandingLeases, ...page2.outstandingLeases, ...page3.outstandingLeases].map(row => row.jobId);
      assert.equal(new Set(ids).size, 5);
      assert.deepEqual({ units: page1.outstandingUnits, candidates: page1.outstandingCandidates,
        submitted: page1.submittedCandidates }, { units: 5, candidates: ranges(5), submitted: "0" });
      assert.deepEqual({ units: page3.outstandingUnits, candidates: page3.outstandingCandidates }, { units: 5, candidates: ranges(5) },
        "counters are authoritative and independent of page size");
    }));

    it("keeps request IDs stable and fences expired generations and duplicate receipts", async () => withFixture(factory, async fixture => {
      await newRun(fixture, "campaign-fence", "run-fence", ranges(2), undefined, 16);
      const request = { runId: "run-fence", requestId: "stable-request", requestedCandidates: rangeSize, leaseDurationMs: 1000 };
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
      assert.equal(await fixture.port.pendingIngestionCount("run-fence"), 1);
      assert.equal((await fixture.port.listRunReceipts("run-fence")).items.length, 1);
      assert.equal((await fixture.port.listRunEvidence("run-fence")).items[0]?.assurance, "unselected");

      const conflictingResult = resultFor(reassigned.assignment, "halted");
      await rejects(() => fixture.port.submit({ ...payload, result: conflictingResult,
        contentHash: contentHash(conflictingResult, reassigned.assignment) }), /conflict/i);
    }));

    it("pages receipts and evidence with independent run-bound cursors", async () => withFixture(factory, async fixture => {
      await newRun(fixture, "campaign-read-pages", "run-read-pages", ranges(3), undefined, 16);
      for (let index = 0; index < 3; index++) {
        const lease = await fixture.port.leaseOutcome({ runId: "run-read-pages", requestId: `read-${index}`,
          requestedCandidates: rangeSize, leaseDurationMs: 60_000 });
        assert.equal(lease.status, "leased");
        if (lease.status !== "leased") return;
        const result = resultFor(lease.assignment);
        await fixture.port.submit({ submissionId: `read-receipt-${index}`, assignment: lease.assignment, result,
          contentHash: contentHash(result, lease.assignment) });
      }
      const receipts1 = await fixture.port.listRunReceipts("run-read-pages", { limit: 2 });
      assert.equal(receipts1.items.length, 2);
      assert.ok(receipts1.nextCursor);
      await rejects(() => fixture.port.listRunReceipts("another-run", { cursor: receipts1.nextCursor! }), /cursor|run/i);
      const receipts2 = await fixture.port.listRunReceipts("run-read-pages", { limit: 2, cursor: receipts1.nextCursor! });
      assert.equal(receipts2.items.length, 1);
      assert.equal(receipts2.nextCursor, null);
      assert.equal(new Set([...receipts1.items, ...receipts2.items].map(item => item.submissionId)).size, 3);

      const evidence1 = await fixture.port.listRunEvidence("run-read-pages", { limit: 1 });
      assert.equal(evidence1.items.length, 1);
      assert.equal(evidence1.items[0]?.winnerCount, 0);
      assert.equal(Object.hasOwn(evidence1.items[0]!, "winners"), false, "run evidence pages contain summaries only");
      assert.ok(evidence1.nextCursor);
      const evidence2 = await fixture.port.listRunEvidence("run-read-pages", { limit: 2, cursor: evidence1.nextCursor! });
      assert.equal(evidence2.items.length, 2);
      assert.equal(evidence2.nextCursor, null);
      assert.equal(new Set([...evidence1.items, ...evidence2.items].map(item => item.submissionId)).size, 3);
    }));

    it("bounds only new reservations and renews current assignment identity idempotently", async () => withFixture(factory, async fixture => {
      await newRun(fixture, "campaign-renew", "run-renew", ranges(2), undefined, 16);
      const request = { runId: "run-renew", requestId: "renew-lease", requestedCandidates: rangeSize,
        leaseDurationMs: 1000, maxOutstandingUnits: 1, maxOutstandingCandidates: rangeSize };
      const first = await fixture.port.leaseOutcome(request);
      assert.equal(first.status, "leased");
      if (first.status !== "leased") return;
      assert.equal(BigInt(first.assignment.interval.endId) - BigInt(first.assignment.interval.startId), CANDIDATE_RANGE_SIZE);
      assert.deepEqual(await fixture.port.leaseOutcome(request), first, "idempotent request is served at quota capacity");
      assert.deepEqual(await fixture.port.leaseOutcome({ ...request, requestId: "blocked-new-unit" }),
        { status: "waiting", reason: "reservation-limit" });
      const held = await fixture.port.runStatus("run-renew");
      assert.deepEqual({ outstandingUnits: held.outstandingUnits, outstandingCandidates: held.outstandingCandidates },
        { outstandingUnits: 1, outstandingCandidates: rangeSize });

      fixture.advanceClock(500);
      const renewalRequest = { runId: "run-renew", requestId: "renew-once", assignment: first.assignment, leaseDurationMs: 1000 };
      const renewed = await fixture.port.renewLease(renewalRequest);
      assert.equal(renewed.status, "renewed");
      if (renewed.status !== "renewed") return;
      assert.ok(Date.parse(renewed.assignment.lease.expiresAt) > Date.parse(first.assignment.lease.expiresAt));
      assert.deepEqual(await fixture.port.renewLease(renewalRequest), renewed, "retrying renewal does not extend twice");
      fixture.advanceClock(100);
      const secondRenewal = await fixture.port.renewLease({ ...renewalRequest, requestId: "renew-twice" });
      assert.equal(secondRenewal.status, "renewed");
      if (secondRenewal.status !== "renewed") return;
      assert.ok(Date.parse(secondRenewal.assignment.lease.expiresAt) > Date.parse(renewed.assignment.lease.expiresAt));
      assert.deepEqual(await fixture.port.renewLease(renewalRequest), renewed,
        "a duplicate renewal returns its exact persisted outcome after later renewal");

      const report = resultFor(first.assignment, "halted");
      const receipt = await fixture.port.submit({ submissionId: "renewed-original-snapshot", assignment: first.assignment,
        result: report, contentHash: contentHash(report, first.assignment) });
      assert.equal(receipt.validation, "pending");
      const released = await fixture.port.runStatus("run-renew");
      assert.deepEqual({ outstandingUnits: released.outstandingUnits, outstandingCandidates: released.outstandingCandidates },
        { outstandingUnits: 0, outstandingCandidates: "0" });
      assert.deepEqual(await fixture.port.renewLease(renewalRequest), renewed,
        "a committed renewal is replayed exactly after submit");
      assert.equal((await fixture.port.renewLease({ ...renewalRequest, requestId: "renew-after-submit" })).status, "stale");
      assert.equal((await fixture.port.leaseOutcome(request)).status, "waiting");
    }));

    it("cannot renew an expired or reassigned generation", async () => withFixture(factory, async fixture => {
      await newRun(fixture, "campaign-renew-expiry", "run-renew-expiry", ranges(2), undefined, 16);
      const request = { runId: "run-renew-expiry", requestId: "lease-expiring", requestedCandidates: rangeSize, leaseDurationMs: 1000 };
      const first = await fixture.port.leaseOutcome(request);
      assert.equal(first.status, "leased");
      if (first.status !== "leased") return;
      fixture.advanceClock(1001);
      assert.equal((await fixture.port.renewLease({ ...request, requestId: "too-late", assignment: first.assignment })).status, "expired");
      const replacement = await fixture.port.leaseOutcome({ ...request, requestId: "replacement" });
      assert.equal(replacement.status, "leased");
      if (replacement.status !== "leased") return;
      assert.ok(BigInt(replacement.assignment.lease.generation) > BigInt(first.assignment.lease.generation));
      assert.equal((await fixture.port.renewLease({ ...request, requestId: "stale-renew", assignment: first.assignment })).status, "stale");
    }));

    it("gates leases through pause, resume, stop and duration expiry", async () => withFixture(factory, async fixture => {
      await newRun(fixture, "campaign-life", "run-life", ranges(3), { kind: "manual" }, 16);
      const request = { runId: "run-life", requestId: "life-request", requestedCandidates: rangeSize, leaseDurationMs: 5000 };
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
      await newRun(fixture, "campaign-life", "run-reissue", ranges(1), { kind: "count" }, 16);
      const reissued = await fixture.port.leaseOutcome({ ...request, runId: "run-reissue", requestId: "reissued" });
      assert.equal(reissued.status, "leased");
      if (reissued.status !== "leased") return;
      assert.deepEqual(reissued.assignment.interval, initial.assignment.interval);
      assert.ok(BigInt(reissued.assignment.lease.generation) > BigInt(initial.assignment.lease.generation));

      const duration = await newRun(fixture, "campaign-expiry", "run-expiry", ranges(1), { kind: "duration", durationMs: 50 }, 16);
      assert.equal(duration.state, "created");
      fixture.advanceClock(51);
      assert.equal((await fixture.port.getRun("run-expiry"))?.state, "expired");
      assert.deepEqual(await fixture.port.leaseOutcome({ ...request, runId: "run-expiry", requestId: "after-expiry" }),
        { status: "expired" });
    }));
  });
}
