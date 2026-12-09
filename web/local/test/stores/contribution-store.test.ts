import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { ContributionService, type ContributionEvidence } from "../../../../shared/contribution.ts";
import { SqliteContributionStore } from "../../src/stores/contribution-store.ts";

test("ledger keeps work pending without accepted Q2 policy and awards idempotently with preassigned integer weight", async () => {
  const dir = mkdtempSync(join(tmpdir(), "contribution-ledger-")); const store = new SqliteContributionStore(join(dir, "db.sqlite"));
  const evidence = sample("event-a"); const closed = new ContributionService(store);
  try {
    assert.equal(await closed.award(evidence, "ledger-a"), "pending");
    const service = new ContributionService(store, { acceptedAssurancePolicyVersions: ["assurance-v2"] });
    assert.equal(await service.award(evidence, "ledger-a"), "awarded");
    assert.equal(await service.award(evidence, "ledger-a"), "already-awarded");
    await assert.rejects(service.award({ ...evidence, eventId: "split-child-delivery", jobId: "split-child-job" }, "ledger-split"), /conflicts/i,
      "split child jobs retain the original stable credit unit and cannot mint a second award");
    assert.equal(await service.recordPending(evidence), "already-recorded", "retry after award does not create a second credit");
    await assert.rejects(service.award({ ...evidence, assignedAmount: "3" }, "ledger-other"), /conflicts/i);
    await assert.rejects(service.award({ ...evidence, jobId: "changed-job" }, "ledger-a"), /conflicts/i);
    await assert.rejects(service.award({ ...evidence, assuranceEvidenceRefs: ["changed-proof"] }, "ledger-a"), /conflicts/i);
    assert.equal(await service.adjust({ ledgerEventId: "adjust-a", sourceEventId: "correction-a", adjustmentOf: "ledger-a",
      contributor: evidence.contributor, category: "search", amount: "-2", occurredAtMs: evidence.occurredAtMs + 100,
      evidenceRefs: ["review:correction"] }), "recorded");
    assert.equal(await service.adjust({ ledgerEventId: "adjust-a", sourceEventId: "correction-a", adjustmentOf: "ledger-a",
      contributor: evidence.contributor, category: "search", amount: "-2", occurredAtMs: evidence.occurredAtMs + 100,
      evidenceRefs: ["review:correction"] }), "already-recorded");
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("snapshots include anonymous contributors, split categories and suppress deleted identities", async () => {
  const dir = mkdtempSync(join(tmpdir(), "contribution-ledger-")); const store = new SqliteContributionStore(join(dir, "db.sqlite"));
  const service = new ContributionService(store, { acceptedAssurancePolicyVersions: ["assurance-v2"] });
  try {
    const at = 1_800_000_000_000;
    await service.award(sample("s1", { category: "search", occurredAtMs: at, assignedAmount: "10" }), "l1");
    await service.award(sample("v1", { category: "validation", occurredAtMs: at, assignedAmount: "3" }), "l2");
    await service.setAlias("acct-1", "  Cobalt  ", true);
    const accounts = new Database(join(dir, "db.sqlite"));
    accounts.exec("CREATE TABLE accounts (account_id TEXT PRIMARY KEY, robohash_id TEXT NOT NULL UNIQUE)");
    accounts.prepare("INSERT INTO accounts VALUES (?, ?)").run("acct-1", "00000000-0000-4000-8000-000000000001");
    accounts.close();
    await (store as any).linkGuestToAccount("guest-1", "acct-1");
    const snapshot = await service.refreshSnapshot({ nowMs: at + 1000, limit: 1 });
    assert.deepEqual(snapshot.rows, [{ rank: 1, alias: "Cobalt", aliasSelected: true, robohashId: "00000000-0000-4000-8000-000000000001", lifetime: { search: "10", validation: "3", total: "13" },
      last30Days: { search: "10", validation: "3", total: "13" } }]);
    assert.equal(JSON.stringify(snapshot).includes("guest-1"), false);
    await service.setAlias("acct-1", "Cobalt", false);
    assert.equal(await service.readSnapshot(), undefined, "alias change invalidates the published snapshot");
    const anonymous = await service.refreshSnapshot({ nowMs: at + 1500 });
    assert.equal(anonymous.rows[0]?.alias, "No alias selected");
    assert.equal(anonymous.rows[0]?.aliasSelected, false);
    await service.setAlias("acct-2", "Hidden", false);
    await service.suppressContributor({ kind: "account", accountId: "acct-1" });
    assert.deepEqual((await service.refreshSnapshot({ nowMs: at + 2000 })).rows, []);
    await assert.rejects(service.setAlias("acct-1", "Cobalt", true), /suppressed/i, "suppressed accounts cannot reclaim an alias through profile editing");
    assert.deepEqual((await service.refreshSnapshot({ nowMs: at + 3000 })).rows, [], "deletion suppression cannot be undone by alias opt-in");
    assert.deepEqual(await service.readSnapshot(), { refreshedAtMs: at + 3000, rows: [] });
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

function sample(eventId: string, patch: Partial<ContributionEvidence> = {}): ContributionEvidence {
  return { eventId, creditUnitId: eventId, jobId: "job-1", executionId: "exec-1", contributor: { kind: "guest", guestId: "guest-1" }, category: "search",
    occurredAtMs: 1_800_000_000_000, assignedWeightVersion: "weight-benchmark-v1", assignedAmount: "10",
    assurancePolicyVersion: "assurance-v2", assuranceEvidenceRefs: ["replay:proof-1"], ...patch };
}

test("snapshot refresh resumes across bounded batches and publishes exact bigint totals only when complete", async () => {
  const dir = mkdtempSync(join(tmpdir(), "contribution-ledger-")); const path = join(dir, "db.sqlite");
  let store = new SqliteContributionStore(path); await new ContributionService(store).setAlias("acct", "Big Int", true); store.close();
  const db = new Database(path);
  db.exec("CREATE TABLE accounts (account_id TEXT PRIMARY KEY, created_at_ms INTEGER NOT NULL, robohash_id TEXT NOT NULL UNIQUE)");
  db.prepare("INSERT INTO accounts VALUES (?, ?, ?)").run("acct", 1, "00000000-0000-4000-8000-000000000001");
  const insert = db.prepare(`INSERT INTO contribution_ledger
    (ledger_event_id,source_event_id,identity_key,identity_kind,category,amount,occurred_at_ms,policy_version,evidence_refs_json)
    VALUES(?,?,?,'account','search','9007199254740993',1800000000000,'assurance-v2','[]')`);
  const add = db.transaction(() => { for (let i=0;i<10_001;i++) insert.run(`l-${i}`,`e-${i}`,"account:acct"); }); add(); db.close();
  store = new SqliteContributionStore(path); const service = new ContributionService(store);
  try {
    const first = await service.refreshSnapshot({ nowMs: 1_800_000_001_000, limit: 10 });
    assert.equal(first.refreshedAtMs, 0, "an incomplete generation keeps its prior public snapshot");
    const complete = await service.refreshSnapshot({ nowMs: 1_800_000_002_000, limit: 10 });
    assert.equal(complete.refreshedAtMs, 1_800_000_001_000, "the resumed generation publishes its original refresh time");
    assert.equal(complete.rows[0].lifetime.search, (BigInt("9007199254740993") * 10_001n).toString());
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
