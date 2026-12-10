import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CANDIDATE_RANGE_SIZE, type AssignedInterval } from "../../shared/domain.ts";
import type { ApplicationPort } from "../core/application-port.ts";
import type { Awaitable, Campaign } from "../core/contracts.ts";

export interface ApplicationPortContractFixture {
  port: ApplicationPort;
  ensureCampaign(campaign: Campaign): Awaitable<Campaign>;
  advanceClock(milliseconds: number): void;
  close(): Awaitable<void>;
}
export type ApplicationPortContractFactory = () => Awaitable<ApplicationPortContractFixture>;

function campaign(campaignId: string): Campaign {
  return { campaignId, length: 16, evaluator: { semanticsRevision: "contract-v1", buildId: "contract-test" } };
}
function resultFor(assignment: AssignedInterval) {
  const count = (BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId)).toString();
  return { protocolVersion: 3, kind: "unit-result", jobId: assignment.jobId, campaignId: assignment.campaignId,
    leaseGeneration: assignment.lease.generation, evaluator: assignment.evaluator,
    outcomes: { halted: "0", cycled: "0", pruned: count, errors: "0" }, winnersByLength: {} };
}
async function withFixture(factory: ApplicationPortContractFactory, action: (fixture: ApplicationPortContractFixture) => Promise<void>) {
  const fixture = await factory();
  try { await action(fixture); } finally { await fixture.close(); }
}

/** Shared account/campaign behavior required of each coordinator adapter. */
export function registerApplicationPortContract(name: string, factory: ApplicationPortContractFactory): void {
  describe(`${name} ApplicationPort contract`, () => {
    it("assigns complete ranges directly to accounts and returns a valid retry", async () => withFixture(factory, async ({ port, ensureCampaign }) => {
      await ensureCampaign(campaign("campaign-a"));
      const input = { accountId: "account-a", campaignId: "campaign-a", requestId: "request-a", requestedRanges: 1 };
      const first = await port.requestCandidateRanges(input);
      const retry = await port.requestCandidateRanges(input);
      assert.equal(first.status, "leased");
      assert.deepEqual(retry, first);
      if (first.status !== "leased") return;
      assert.equal(BigInt(first.assignment.interval.endId) - BigInt(first.assignment.interval.startId), CANDIDATE_RANGE_SIZE);
      assert.equal(Object.hasOwn(first.assignment, "runId"), false);
    }));

    it("uses account-scoped request IDs and account-wide limits across campaigns", async () => withFixture(factory, async ({ port, ensureCampaign }) => {
      await ensureCampaign(campaign("campaign-a"));
      await ensureCampaign(campaign("campaign-b"));
      const first = await port.requestCandidateRanges({ accountId: "account-a", campaignId: "campaign-a",
        requestId: "shared-id", requestedRanges: 1, maxOutstandingUnits: 1 });
      const duplicateForOtherAccount = await port.requestCandidateRanges({ accountId: "account-b", campaignId: "campaign-a",
        requestId: "shared-id", requestedRanges: 1, maxOutstandingUnits: 1 });
      const blocked = await port.requestCandidateRanges({ accountId: "account-a", campaignId: "campaign-b",
        requestId: "next-session", requestedRanges: 1, maxOutstandingUnits: 1 });
      assert.equal(first.status, "leased");
      assert.equal(duplicateForOtherAccount.status, "leased");
      assert.equal(blocked.status, "waiting");
      if (first.status === "leased" && duplicateForOtherAccount.status === "leased")
        assert.notEqual(first.assignment.jobId, duplicateForOtherAccount.assignment.jobId);
    }));

    it("immediately requeues an expired range while keeping its old request non-allocating", async () => withFixture(factory, async fixture => {
      await fixture.ensureCampaign(campaign("campaign-expiry"));
      const request = { accountId: "account-a", campaignId: "campaign-expiry", requestId: "old-id", requestedRanges: 1 };
      const first = await fixture.port.requestCandidateRanges(request);
      assert.equal(first.status, "leased");
      if (first.status !== "leased") return;
      fixture.advanceClock(86_400_001);
      const fresh = await fixture.port.requestCandidateRanges({ ...request, requestId: "fresh-id" });
      assert.equal(fresh.status, "leased");
      if (fresh.status !== "leased") return;
      assert.deepEqual(fresh.assignment.interval, first.assignment.interval);
      assert.equal((await fixture.port.requestCandidateRanges(request)).status, "waiting");
      const status = await fixture.port.accountCampaignStatus("account-a", "campaign-expiry");
      assert.equal(status.outstandingUnits, 1, "only the fresh replacement assignment counts as active work");
    }));

    it("accepts owner-scoped receipts and exposes account/campaign progress", async () => withFixture(factory, async ({ port, ensureCampaign }) => {
      await ensureCampaign(campaign("campaign-receipts"));
      const leased = await port.requestCandidateRanges({ accountId: "account-a", campaignId: "campaign-receipts",
        requestId: "receipt-request", requestedRanges: 1 });
      assert.equal(leased.status, "leased");
      if (leased.status !== "leased") return;
      const payload = { accountId: "account-a", submissionId: "submission-a", assignment: leased.assignment,
        result: resultFor(leased.assignment) };
      const receipt = await port.submit(payload);
      assert.equal((await port.submit(payload)).submissionId, receipt.submissionId);
      assert.equal((await port.accountCampaignStatus("account-a", "campaign-receipts")).outstandingUnits, 0);
      assert.equal((await port.listAccountCampaignReceipts("account-a", "campaign-receipts")).items.length, 1);
      await assert.rejects(async () => port.submit({ ...payload, accountId: "account-b" }), /another account|account/i);
    }));
  });
}
