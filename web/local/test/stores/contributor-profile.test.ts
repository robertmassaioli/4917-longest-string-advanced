import assert from "node:assert/strict";
import { syncRangeStatus } from "../../src/server/range-status.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { ContributionService, type ContributionEvidence } from "../../../../shared/contribution.ts";
import { SqliteContributionStore, PROFILE_ACTIVITY_WEEKS } from "../../src/stores/contribution-store.ts";
import { CandidateRangeValidationService } from "../../src/server/candidate-range-validation.ts";
import { SqliteAccountStore } from "../../src/auth/account-store.ts";

const DAY = 86_400_000;
// 2027-01-13 (a Wednesday) at 12:00 UTC.
const NOW = Date.UTC(2027, 0, 13, 12);
const ID = { a: "00000000-0000-4000-8000-00000000000a", b: "00000000-0000-4000-8000-00000000000b", c: "00000000-0000-4000-8000-00000000000c" };

function evidence(eventId: string, accountId: string, patch: Partial<ContributionEvidence> = {}): ContributionEvidence {
  return { eventId, creditUnitId: eventId, jobId: `job-${eventId}`, executionId: "exec", contributor: { kind: "account", accountId },
    category: "search", occurredAtMs: NOW - DAY, assignedWeightVersion: "weight-v1", assignedAmount: "10",
    assurancePolicyVersion: "assurance-v2", assuranceEvidenceRefs: ["replay:proof"], ...patch };
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "contributor-profile-"));
  const path = join(dir, "db.sqlite");
  const db = new Database(path);
  db.exec("CREATE TABLE accounts (account_id TEXT PRIMARY KEY, created_at_ms INTEGER NOT NULL, robohash_id TEXT NOT NULL UNIQUE)");
  for (const [account, robohashId] of Object.entries(ID)) db.prepare("INSERT INTO accounts VALUES (?,?,?)").run(account, 1, robohashId);
  db.close();
  const store = new SqliteContributionStore(path);
  const service = new ContributionService(store, { acceptedAssurancePolicyVersions: ["assurance-v2"] });
  return { dir, path, store, service, close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("profiles are public by default, show unnamed contributors, and rank like the leaderboard", async () => {
  const { store, service, close } = fixture();
  try {
    assert.deepEqual(store.readContributorProfile(ID.a, undefined, NOW), { kind: "not-ready" }, "no snapshot has been published yet");
    await service.award(evidence("a1", "a", { assignedAmount: "30" }), "la1");
    await service.award(evidence("a2", "a", { category: "validation", assignedAmount: "5", occurredAtMs: NOW - 40 * DAY }), "la2");
    await service.award(evidence("b1", "b", { assignedAmount: "50" }), "lb1");
    await service.setAlias("b", "Cobalt", true);
    // Limit the leaderboard to one row: profiles still rank everyone.
    const leaderboard = await service.refreshSnapshot({ nowMs: NOW, limit: 1 });
    assert.equal(leaderboard.rows.length, 1);

    const b = store.readContributorProfile(ID.b, undefined, NOW);
    assert.equal(b.kind, "full");
    if (b.kind !== "full") return;
    assert.equal(b.alias, "Cobalt");
    assert.equal(b.lifetimeRank, leaderboard.rows[0]!.rank, "profile rank equals the leaderboard row");
    assert.deepEqual(b.lifetime, leaderboard.rows[0]!.lifetime);
    assert.equal(b.refreshedAtMs, NOW);

    const a = store.readContributorProfile(ID.a, undefined, NOW);
    assert.equal(a.kind, "full");
    if (a.kind !== "full") return;
    assert.equal(a.alias, null, "an account without a public alias is an unnamed contributor (Q2)");
    assert.equal(a.ranked, true);
    assert.equal(a.lifetimeRank, 2, "accounts outside the top N still get an exact rank");
    assert.equal(a.rankedContributors, 2);
    assert.deepEqual(a.lifetime, { search: "30", validation: "5", total: "35" });
    assert.deepEqual(a.last30Days, { search: "30", validation: "0", total: "30" });
    assert.equal(a.recency, "this-week");
    assert.equal(a.firstActiveYearMonth, 202612, "the validation award 40 days earlier was in December 2026");
    assert.equal(a.weekly.length, PROFILE_ACTIVITY_WEEKS);
    const currentWeek = a.weekly.at(-1)!;
    assert.equal(new Date(currentWeek.weekStartDay * DAY).getUTCDay(), 1, "weeks start on Monday UTC");
    assert.equal(currentWeek.weekStartDay, Date.UTC(2027, 0, 11) / DAY);
    assert.equal(currentWeek.total, "30");
    assert.equal(a.weekly.reduce((sum, week) => sum + BigInt(week.total), 0n), 35n);
    assert.deepEqual(a.ranges, { validated: 0, beingChecked: 0, underReview: 0, notAccepted: 0 });

    const c = store.readContributorProfile(ID.c, undefined, NOW);
    assert.equal(c.kind, "full", "an account with no credit still has a page");
    if (c.kind === "full") { assert.equal(c.ranked, false); assert.equal(c.recency, "none"); assert.equal(c.firstActiveYearMonth, null); }

    assert.deepEqual(store.readContributorProfile("00000000-0000-4000-8000-0000000000ff", undefined, NOW), { kind: "not-found" });
  } finally { close(); }
});

test("a private profile shows only the avatar to others, the full profile to its owner, and suppression wins", async () => {
  const { store, service, close } = fixture();
  try {
    await service.award(evidence("a1", "a"), "la1");
    await service.setAlias("a", "Quiet", true);
    await service.refreshSnapshot({ nowMs: NOW });
    assert.equal(store.readProfilePrivate("a"), false, "public is the default");
    store.setProfilePrivate("a", true, NOW);
    assert.deepEqual(store.readContributorProfile(ID.a, undefined, NOW), { kind: "private", robohashId: ID.a });
    assert.deepEqual(store.readContributorProfile(ID.a, "b", NOW), { kind: "private", robohashId: ID.a }, "another signed-in account sees the private page");
    const owner = store.readContributorProfile(ID.a, "a", NOW);
    assert.equal(owner.kind, "full");
    if (owner.kind === "full") { assert.equal(owner.ownerViewOfPrivate, true); assert.equal(owner.alias, "Quiet"); }

    await service.setAlias("a", null, false);
    assert.equal(store.readProfilePrivate("a"), true, "alias changes never change the privacy setting");
    store.setProfilePrivate("a", false, NOW);
    await service.refreshSnapshot({ nowMs: NOW });
    assert.equal(store.readContributorProfile(ID.a, undefined, NOW).kind, "full", "switching back to public is immediate");

    await service.suppressContributor({ kind: "account", accountId: "a" });
    assert.deepEqual(store.readContributorProfile(ID.a, undefined, NOW), { kind: "private", robohashId: ID.a });
    assert.deepEqual(store.readContributorProfile(ID.a, "a", NOW), { kind: "private", robohashId: ID.a }, "a suppressed owner also sees the private page");
    assert.equal(store.readEffectiveProfilePrivate("a"), true);
  } finally { close(); }
});

test("daily credit follows awards and adjustments, and history is backfilled once", async () => {
  const { path, store, service, close } = fixture();
  try {
    await service.award(evidence("a1", "a", { assignedAmount: "10" }), "la1");
    await service.adjust({ ledgerEventId: "adj", sourceEventId: "adj-src", adjustmentOf: "la1", contributor: { kind: "account", accountId: "a" },
      category: "search", amount: "-4", occurredAtMs: NOW - DAY, evidenceRefs: ["review"] });
    const db = new Database(path);
    assert.deepEqual(db.prepare("SELECT search, validation FROM contribution_daily_totals WHERE account_id='a'").get(), { search: "6", validation: "0" });
    // Simulate history recorded before the rollup existed.
    db.exec("DELETE FROM contribution_daily_totals; DELETE FROM contribution_profile_meta;");
    db.close();
    store.close();
    const reopened = new SqliteContributionStore(path);
    const check = new Database(path);
    assert.deepEqual(check.prepare("SELECT search FROM contribution_daily_totals WHERE account_id='a'").get(), { search: "6" });
    check.close();
    reopened.close();
    const again = new SqliteContributionStore(path);
    const recheck = new Database(path);
    assert.equal((recheck.prepare("SELECT COUNT(*) AS n FROM contribution_daily_totals").get() as {n:number}).n, 1, "backfill runs once");
    recheck.close();
    again.close();
  } finally { rmSync(join(path, ".."), { recursive: true, force: true }); void close; }
});

test("range status counts match the account page mapping and submitted ranges feed weekly activity", async () => {
  const { path, store, service, close } = fixture();
  const validation = new CandidateRangeValidationService(path, { clock: () => NOW });
  try {
    validation.ensureAccount("a");
    for (const range of ["r1", "r2", "r3"]) {
      validation.createRange(range, `${range}-primary`);
      const job = validation.assign(range, "primary", "a", 60_000);
      validation.submitValidation(job.jobId, job.generation, "f", true, NOW);
    }
    const db = new Database(path);
    db.prepare("UPDATE validation_ranges SET state='accepted' WHERE range_id='r1'").run();
    db.prepare("UPDATE validation_ranges SET state='needs_review' WHERE range_id='r2'").run();
    db.prepare("UPDATE validation_ranges SET state='rejected' WHERE range_id='r3'").run();
    // States forced directly in SQL bypass the service, so re-derive the counters as the service would.
    for (const range of ["r1", "r2", "r3"]) syncRangeStatus(db, range);
    db.close();
    validation.createRange("r4", "r4-primary");
    const pending = validation.assign("r4", "primary", "a", 60_000);
    validation.submitValidation(pending.jobId, pending.generation, "f", true, NOW);
    await service.award(evidence("a1", "a"), "la1");
    await service.refreshSnapshot({ nowMs: NOW });
    const profile = store.readContributorProfile(ID.a, undefined, NOW);
    assert.equal(profile.kind, "full");
    if (profile.kind !== "full") return;
    const state = new Database(path).prepare("SELECT state FROM validation_ranges WHERE range_id='r4'").get() as {state:string};
    const expectedChecking = ["primary_assigned", "awaiting_replay", "tie_break_assigned"].includes(state.state) ? 1 : 0;
    assert.equal(profile.ranges.validated, 1);
    assert.equal(profile.ranges.underReview, 1);
    assert.equal(profile.ranges.notAccepted, 1);
    assert.equal(profile.ranges.beingChecked, expectedChecking);
    assert.equal(profile.weekly.at(-1)!.ranges, 4, "every received primary result counts, whatever its status");
    assert.equal(profile.recency, "today");
  } finally { validation.close(); close(); }
});

test("merging accounts keeps the more restrictive privacy setting and sums daily activity", async () => {
  const dir = mkdtempSync(join(tmpdir(), "contributor-profile-merge-"));
  const path = join(dir, "db.sqlite");
  const accounts = new SqliteAccountStore(path);
  const store = new SqliteContributionStore(path);
  try {
    const survivor = "survivor-account", loser = "loser-account";
    await accounts.createAccount({ provider: "google", issuer: "https://accounts.google.com", subject: "s1" }, survivor);
    await accounts.createAccount({ provider: "google", issuer: "https://accounts.google.com", subject: "s2" }, loser);
    const service = new ContributionService(store, { acceptedAssurancePolicyVersions: ["assurance-v2"] });
    await service.award(evidence("s1", survivor), "ls1");
    await service.award(evidence("l1", loser), "ll1");
    store.setProfilePrivate(loser, true, NOW);
    await accounts.mergeAccounts(survivor, loser, { provider: "google", issuer: "https://accounts.google.com", subject: "s2" });
    assert.equal(store.readProfilePrivate(survivor), true, "Q10: either account private makes the merged profile private");
    const db = new Database(path);
    assert.deepEqual(db.prepare("SELECT account_id, search FROM contribution_daily_totals").all(), [{ account_id: survivor, search: "20" }]);
    db.close();
  } finally { store.close(); accounts.close(); rmSync(dir, { recursive: true, force: true }); }
});
