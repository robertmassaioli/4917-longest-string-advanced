import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { ContributionService, type ContributionEvidence } from "../../../../shared/contribution.ts";
import { SqliteContributionStore } from "../../src/stores/contribution-store.ts";

test("startup deletes guest contribution rows and removes guest-only identity constraints", async () => {
  const dir = mkdtempSync(join(tmpdir(), "contribution-guest-cleanup-")); const path = join(dir, "db.sqlite");
  const legacy = new Database(path);
  legacy.exec(`CREATE TABLE contribution_pending (
      event_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, execution_id TEXT NOT NULL, identity_key TEXT NOT NULL,
      identity_kind TEXT NOT NULL CHECK(identity_kind IN ('guest','account')), category TEXT NOT NULL CHECK(category IN ('search','validation')),
      occurred_at_ms INTEGER NOT NULL, weight_version TEXT, assigned_amount TEXT, policy_version TEXT, evidence_refs_json TEXT NOT NULL
    );
    CREATE TABLE contribution_ledger (
      ledger_event_id TEXT PRIMARY KEY, source_event_id TEXT NOT NULL UNIQUE, adjustment_of TEXT,
      identity_key TEXT NOT NULL, identity_kind TEXT NOT NULL CHECK(identity_kind IN ('guest','account')),
      category TEXT NOT NULL CHECK(category IN ('search','validation')), amount TEXT NOT NULL, job_id TEXT, execution_id TEXT,
      occurred_at_ms INTEGER NOT NULL, weight_version TEXT, policy_version TEXT NOT NULL, evidence_refs_json TEXT NOT NULL
    );
    INSERT INTO contribution_pending VALUES ('guest-event','job','exec','guest:g','guest','search',1,NULL,NULL,NULL,'[]');
    INSERT INTO contribution_pending VALUES ('account-event','job','exec','account:a','account','search',1,NULL,NULL,NULL,'[]');
    INSERT INTO contribution_ledger VALUES ('guest-ledger','guest-source',NULL,'guest:g','guest','search','1','job','exec',1,NULL,'assurance-v2','[]');
    INSERT INTO contribution_ledger VALUES ('account-ledger','account-source',NULL,'account:a','account','search','1','job','exec',1,NULL,'assurance-v2','[]');`);
  legacy.close();
  const store = new SqliteContributionStore(path);
  try {
    const inspect = new Database(path, { readonly: true });
    try {
      for (const table of ["contribution_pending", "contribution_ledger"]) {
        const schema = (inspect.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table) as {sql:string}).sql;
        assert.equal(schema.includes("guest"), false);
        assert.equal(inspect.prepare(`SELECT count(*) AS count FROM ${table} WHERE identity_kind='guest'`).get().count, 0);
        assert.equal(inspect.prepare(`SELECT count(*) AS count FROM ${table} WHERE identity_kind='account'`).get().count, 1);
      }
    } finally { inspect.close(); }
    await assert.rejects(async () => {
      const db = new Database(path);
      try { db.prepare(`INSERT INTO contribution_pending VALUES ('new-guest','job','exec','guest:g','guest','search',1,NULL,NULL,NULL,'[]',NULL)`).run(); }
      finally { db.close(); }
    }, /CHECK constraint/);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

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
  const dir = mkdtempSync(join(tmpdir(), "contribution-ledger-")); const path = join(dir, "db.sqlite");
  seedAccount(path, "acct-1", "00000000-0000-4000-8000-000000000001");
  const store = new SqliteContributionStore(path);
  const service = new ContributionService(store, { acceptedAssurancePolicyVersions: ["assurance-v2"] });
  try {
    const at = 1_800_000_000_000;
    await service.award(sample("s1", { category: "search", occurredAtMs: at, assignedAmount: "10" }), "l1");
    await service.award(sample("v1", { category: "validation", occurredAtMs: at, assignedAmount: "3" }), "l2");
    await service.setAlias("acct-1", "  Cobalt  ", true);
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
  return { eventId, creditUnitId: eventId, jobId: "job-1", executionId: "exec-1", contributor: { kind: "account", accountId: "acct-1" }, category: "search",
    occurredAtMs: 1_800_000_000_000, assignedWeightVersion: "weight-benchmark-v1", assignedAmount: "10",
    assurancePolicyVersion: "assurance-v2", assuranceEvidenceRefs: ["replay:proof-1"], ...patch };
}

function seedAccount(path: string, accountId: string, robohashId: string): void {
  const db = new Database(path);
  db.exec("CREATE TABLE accounts (account_id TEXT PRIMARY KEY, created_at_ms INTEGER NOT NULL, robohash_id TEXT NOT NULL UNIQUE)");
  db.prepare("INSERT INTO accounts VALUES (?, ?, ?)").run(accountId, 1, robohashId);
  db.close();
}

test("snapshot refresh resumes across bounded batches and publishes exact bigint totals only when complete", async () => {
  const dir = mkdtempSync(join(tmpdir(), "contribution-ledger-")); const path = join(dir, "db.sqlite");
  seedAccount(path, "acct", "00000000-0000-4000-8000-000000000002");
  let store = new SqliteContributionStore(path); await new ContributionService(store).setAlias("acct", "Big Int", true); store.close();
  const db = new Database(path);
  // The snapshot reads one row per account per day (Proposal 046), so more
  // than one refresh budget of daily rows forces a resumed build.
  const insert = db.prepare(`INSERT INTO contribution_daily_totals (account_id,day,search,validation,ranges)
    VALUES('acct',?,'9007199254740993','0',0)`);
  const add = db.transaction(() => { for (let i=0;i<10_001;i++) insert.run(10_000 + i); }); add(); db.close();
  store = new SqliteContributionStore(path); const service = new ContributionService(store);
  try {
    const first = await service.refreshSnapshot({ nowMs: 1_800_000_001_000, limit: 10 });
    assert.equal(first.refreshedAtMs, 0, "an incomplete generation keeps its prior public snapshot");
    const complete = await service.refreshSnapshot({ nowMs: 1_800_000_002_000, limit: 10 });
    assert.equal(complete.refreshedAtMs, 1_800_000_001_000, "the resumed generation publishes its original refresh time");
    assert.equal(complete.rows[0].lifetime.search, (BigInt("9007199254740993") * 10_001n).toString());
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("the public snapshot is built from daily totals, even with an empty ledger, and recent means the last 30 UTC days", async () => {
  const dir = mkdtempSync(join(tmpdir(), "contribution-daily-")); const path = join(dir, "db.sqlite");
  seedAccount(path, "acct", "00000000-0000-4000-8000-000000000003");
  let store = new SqliteContributionStore(path); store.close();
  const nowMs = 1_800_000_000_000, today = Math.floor(nowMs / 86_400_000);
  const db = new Database(path);
  db.prepare("INSERT INTO contribution_daily_totals (account_id,day,search,validation,ranges) VALUES ('acct',?,?,?,1)").run(today - 31, "100", "0");
  db.prepare("INSERT INTO contribution_daily_totals (account_id,day,search,validation,ranges) VALUES ('acct',?,?,?,1)").run(today - 30, "20", "3");
  db.prepare("INSERT INTO contribution_daily_totals (account_id,day,search,validation,ranges) VALUES ('acct',?,?,?,1)").run(today, "5", "0");
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM contribution_ledger").get() as { count: number }).count, 0);
  db.close();
  store = new SqliteContributionStore(path);
  try {
    const snapshot = await new ContributionService(store).refreshSnapshot({ nowMs, limit: 10 });
    assert.equal(snapshot.refreshedAtMs, nowMs);
    assert.equal(snapshot.rows.length, 1);
    assert.equal(snapshot.rows[0].lifetime.search, "125");
    assert.equal(snapshot.rows[0].lifetime.validation, "3");
    assert.equal(snapshot.rows[0].last30Days.search, "25", "day today-31 is outside the recent window; today-30 is inside");
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
