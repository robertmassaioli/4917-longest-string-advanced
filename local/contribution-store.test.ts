import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ContributionService, type ContributionEvidence } from "../shared/contribution.ts";
import { SqliteContributionStore } from "./contribution-store.ts";

test("ledger keeps work pending without accepted Q2 policy and awards idempotently with preassigned integer weight", async () => {
  const dir = mkdtempSync(join(tmpdir(), "contribution-ledger-")); const store = new SqliteContributionStore(join(dir, "db.sqlite"));
  const evidence = sample("event-a"); const closed = new ContributionService(store);
  try {
    assert.equal(await closed.award(evidence, "ledger-a"), "pending");
    const service = new ContributionService(store, { acceptedAssurancePolicyVersions: ["assurance-v2"] });
    assert.equal(await service.award(evidence, "ledger-a"), "awarded");
    assert.equal(await service.award(evidence, "ledger-a"), "already-awarded");
    assert.equal(await service.recordPending(evidence), "already-recorded", "retry after award does not create a second credit");
    await assert.rejects(service.award({ ...evidence, assignedAmount: "3" }, "ledger-other"), /conflicts/i);
    assert.equal(await service.adjust({ ledgerEventId: "adjust-a", sourceEventId: "correction-a", adjustmentOf: "ledger-a",
      contributor: evidence.contributor, category: "search", amount: "-2", occurredAtMs: evidence.occurredAtMs + 100,
      evidenceRefs: ["review:correction"] }), "recorded");
    assert.equal(await service.adjust({ ledgerEventId: "adjust-a", sourceEventId: "correction-a", adjustmentOf: "ledger-a",
      contributor: evidence.contributor, category: "search", amount: "-2", occurredAtMs: evidence.occurredAtMs + 100,
      evidenceRefs: ["review:correction"] }), "already-recorded");
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("snapshots are opt-in, bounded, split categories and suppress deleted identities", async () => {
  const dir = mkdtempSync(join(tmpdir(), "contribution-ledger-")); const store = new SqliteContributionStore(join(dir, "db.sqlite"));
  const service = new ContributionService(store, { acceptedAssurancePolicyVersions: ["assurance-v2"] });
  try {
    const at = 1_800_000_000_000;
    await service.award(sample("s1", { category: "search", occurredAtMs: at, assignedAmount: "10" }), "l1");
    await service.award(sample("v1", { category: "validation", occurredAtMs: at, assignedAmount: "3" }), "l2");
    await service.setAlias("acct-1", "  Cobalt  ", true);
    await (store as any).linkGuestToAccount("guest-1", "acct-1");
    const snapshot = await service.refreshSnapshot({ nowMs: at + 1000, limit: 1 });
    assert.deepEqual(snapshot.rows, [{ rank: 1, alias: "Cobalt", lifetime: { search: "10", validation: "3", total: "13" },
      last30Days: { search: "10", validation: "3", total: "13" } }]);
    assert.equal(JSON.stringify(snapshot).includes("guest-1"), false);
    await service.setAlias("acct-2", "Hidden", false);
    await service.suppressContributor({ kind: "account", accountId: "acct-1" });
    assert.deepEqual((await service.refreshSnapshot({ nowMs: at + 2000 })).rows, []);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

function sample(eventId: string, patch: Partial<ContributionEvidence> = {}): ContributionEvidence {
  return { eventId, jobId: "job-1", executionId: "exec-1", contributor: { kind: "guest", guestId: "guest-1" }, category: "search",
    occurredAtMs: 1_800_000_000_000, assignedWeightVersion: "weight-benchmark-v1", assignedAmount: "10",
    assurancePolicyVersion: "assurance-v2", assuranceEvidenceRefs: ["replay:proof-1"], ...patch };
}
