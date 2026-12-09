import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { CANDIDATE_RANGE_SIZE, canonicalUnitResultBytes, parseCanonicalUnitResult, type AssignedInterval, type CanonicalUnitResult } from "../../shared/domain.ts";
import type { ApplicationPort } from "../core/application-port.ts";
import type { Awaitable, Campaign } from "../core/contracts.ts";
import { prepareReceiptCommand, type ReceiptStore } from "../core/receipt-store.ts";

export interface ReceiptStoreContractFixture {
  receipts: ReceiptStore;
  application: ApplicationPort;
  ensureCampaign(campaign: Campaign): Awaitable<unknown>;
  close(): Awaitable<void>;
}

export type ReceiptStoreContractFactory = () => Awaitable<ReceiptStoreContractFixture>;

function digest(result: CanonicalUnitResult, assignment: AssignedInterval): string {
  return createHash("sha256").update(canonicalUnitResultBytes(result), "utf8").digest("hex");
}

function report(assignment: AssignedInterval): Omit<CanonicalUnitResult, "validation"> {
  const count = (BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId)).toString();
  const result = parseCanonicalUnitResult({
    protocolVersion: assignment.protocolVersion, kind: "unit-result", jobId: assignment.jobId,
    campaignId: assignment.campaignId, runId: assignment.runId, length: assignment.length,
    interval: assignment.interval, leaseGeneration: assignment.lease.generation, evaluator: assignment.evaluator,
    outcomes: { halted: "0", cycled: "0", pruned: count, errors: "0" }, bestScore: null, winners: [],
  }, assignment);
  const { validation: _validation, ...wire } = result;
  return wire;
}

/** Register shared semantic checks for a transactional receipt storage adapter. */
export function registerReceiptStoreContract(name: string, factory: ReceiptStoreContractFactory): void {
  describe(`${name} ReceiptStore contract`, () => {
    it("records a canonical receipt once and preserves owner-scoped idempotency after stop", async () => {
      const fixture = await factory();
      try {
        const guest = await fixture.application.createGuestSession("a".repeat(64), "receipt-store-guest");
        const campaign = { campaignId: "receipt-store-campaign", length: 16,
          evaluator: { semanticsRevision: "receipt-store-v1", buildId: "receipt-store-test" } };
        await fixture.ensureCampaign(campaign);
        await fixture.application.createRun({ runId: "receipt-store-run", guestId: guest.guestId,
          campaignId: campaign.campaignId, candidateAllowance: CANDIDATE_RANGE_SIZE.toString() });
        const lease = await fixture.application.leaseOutcome({ runId: "receipt-store-run", requestId: "receipt-store-lease",
          requestedCandidates: CANDIDATE_RANGE_SIZE.toString(), leaseDurationMs: 10_000 });
        assert.equal(lease.status, "leased");
        if (lease.status !== "leased") return;
        const result = report(lease.assignment);
        const contentHash = digest(parseCanonicalUnitResult(result, lease.assignment), lease.assignment);
        const command = prepareReceiptCommand({ submissionId: "receipt-store-submission", ownerId: guest.guestId,
          assignment: lease.assignment, result, contentHash }, digest);
        const first = await fixture.receipts.receive(command);
        assert.equal(first.state, "received");
        assert.equal(first.validation, "pending");
        await fixture.application.stopRun("receipt-store-run");
        assert.deepEqual(await fixture.receipts.receive(command), first);
        await assert.rejects(async () => await fixture.receipts.receive({ ...command, ownerId: "foreign-guest" }), /owner/i);
        await assert.rejects(async () => await fixture.receipts.receive({ ...command, contentHash: "0".repeat(64) }), /hash|content/i);
      } finally {
        await fixture.close();
      }
    });
  });
}
