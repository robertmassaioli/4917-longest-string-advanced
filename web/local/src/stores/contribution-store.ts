import Database from "better-sqlite3";
import type { ContributionAlias, ContributionEvidence, ContributionIdentity, ContributionLedgerEvent, ContributionSnapshot,
  ContributionStore, PublicContributionRow, SnapshotOptions } from "../../../../shared/contribution.ts";
import { CONTRIBUTION_SNAPSHOT_REFRESH_MAX_EVENTS, NO_ALIAS_SELECTED, integerAmount, validateEvidence, validateIdentity } from "../../../../shared/contribution.ts";
import { CONTRIBUTION_DAILY_TOTALS_DDL, utcDay } from "./profile-schema.ts";
import { readRangeStatus } from "../server/range-status.ts";

/** Weeks of public activity on a contributor profile (Proposal 045, Q4). */
export const PROFILE_ACTIVITY_WEEKS = 26;
export type ProfileRecency = "today" | "this-week" | "this-month" | "earlier" | "none";
export interface ProfileTotals { search: string; validation: string; total: string; }
export interface ProfileWeek { weekStartDay: number; search: string; validation: string; total: string; ranges: number; }
export interface ProfileRangeStatus { validated: number; beingChecked: number; underReview: number; notAccepted: number; }
export interface FullContributorProfile {
  kind: "full";
  /** Internal only, for reading the contributor's finds. Never serialized. */
  accountId: string;
  robohashId: string;
  /** Null for an unnamed contributor (no public alias). */
  alias: string | null;
  ownerViewOfPrivate: boolean;
  refreshedAtMs: number;
  /** False when the account has no credit in the published snapshot yet. */
  ranked: boolean;
  lifetimeRank: number;
  rankedContributors: number;
  lifetime: ProfileTotals;
  last30Days: ProfileTotals;
  ranges: ProfileRangeStatus;
  /** UTC year and month of the first recorded activity, for example 202611. */
  firstActiveYearMonth: number | null;
  recency: ProfileRecency;
  weekly: ProfileWeek[];
}
export type ContributorProfileRead =
  | { kind: "not-found" }
  | { kind: "private"; robohashId: string }
  | { kind: "not-ready" }
  | FullContributorProfile;

/** Append-only contribution ledger and bounded public snapshot projection on the local SQLite database. */
export class SqliteContributionStore implements ContributionStore {
  readonly #db: Database.Database;
  constructor(path: string) {
    this.#db = new Database(path); this.#db.pragma("journal_mode = WAL"); this.#db.pragma("busy_timeout = 5000");
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS contribution_pending (
        event_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, execution_id TEXT NOT NULL, identity_key TEXT NOT NULL,
        identity_kind TEXT NOT NULL CHECK(identity_kind = 'account'), category TEXT NOT NULL CHECK(category IN ('search','validation')),
        occurred_at_ms INTEGER NOT NULL, weight_version TEXT, assigned_amount TEXT, policy_version TEXT, evidence_refs_json TEXT NOT NULL, credit_unit_id TEXT
      );
      CREATE TABLE IF NOT EXISTS contribution_ledger (
        ledger_event_id TEXT PRIMARY KEY, source_event_id TEXT NOT NULL UNIQUE, adjustment_of TEXT,
        identity_key TEXT NOT NULL, identity_kind TEXT NOT NULL CHECK(identity_kind = 'account'),
        category TEXT NOT NULL CHECK(category IN ('search','validation')), amount TEXT NOT NULL, job_id TEXT, execution_id TEXT,
        occurred_at_ms INTEGER NOT NULL, weight_version TEXT, policy_version TEXT NOT NULL, evidence_refs_json TEXT NOT NULL, credit_unit_id TEXT
      );
      CREATE INDEX IF NOT EXISTS contribution_ledger_by_time ON contribution_ledger(occurred_at_ms);
      CREATE TABLE IF NOT EXISTS contribution_aliases (
        account_id TEXT PRIMARY KEY, alias TEXT, alias_key TEXT, opted_in INTEGER NOT NULL CHECK(opted_in IN (0,1)), deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1))
      );
      CREATE TABLE IF NOT EXISTS contribution_suppressed (
        identity_key TEXT PRIMARY KEY, identity_kind TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS contribution_snapshots (
        snapshot_key TEXT PRIMARY KEY CHECK(snapshot_key = 'public'), refreshed_at_ms INTEGER NOT NULL, rows_json TEXT NOT NULL,
        memberships_json TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE IF NOT EXISTS contribution_snapshot_build (
        build_key TEXT PRIMARY KEY CHECK(build_key='public'), phase TEXT NOT NULL, last_rowid INTEGER NOT NULL,
        max_rowid INTEGER NOT NULL, cursor TEXT NOT NULL, top_rows_json TEXT NOT NULL, now_ms INTEGER NOT NULL, limit_rows INTEGER NOT NULL, revision INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS contribution_snapshot_meta (
        meta_key TEXT PRIMARY KEY CHECK(meta_key='public'), revision INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS contribution_snapshot_build_totals (
        identity_key TEXT PRIMARY KEY, identity_kind TEXT NOT NULL, search TEXT NOT NULL, validation TEXT NOT NULL,
        recent_search TEXT NOT NULL, recent_validation TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS contribution_snapshot_build_accounts (
        account_id TEXT PRIMARY KEY, alias TEXT NOT NULL, alias_selected INTEGER NOT NULL CHECK(alias_selected IN (0,1)),
        robohash_id TEXT NOT NULL, search TEXT NOT NULL, validation TEXT NOT NULL, recent_search TEXT NOT NULL, recent_validation TEXT NOT NULL
      );
      INSERT OR IGNORE INTO contribution_snapshot_meta(meta_key,revision) VALUES('public',0);
      -- Proposal 045: contributor profiles. A missing settings row means public.
      CREATE TABLE IF NOT EXISTS contribution_profile_settings (
        account_id TEXT PRIMARY KEY, profile_private INTEGER NOT NULL DEFAULT 0 CHECK(profile_private IN (0,1)), updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS contribution_profile_snapshot (
        account_id TEXT PRIMARY KEY, lifetime_rank INTEGER NOT NULL, search TEXT NOT NULL, validation TEXT NOT NULL,
        recent_search TEXT NOT NULL, recent_validation TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS contribution_profile_build (
        account_id TEXT PRIMARY KEY, alias TEXT NOT NULL, robohash_id TEXT NOT NULL, search TEXT NOT NULL, validation TEXT NOT NULL,
        recent_search TEXT NOT NULL, recent_validation TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS contribution_profile_meta (meta_key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    this.#db.exec(CONTRIBUTION_DAILY_TOTALS_DDL);
    for (const table of ["contribution_pending", "contribution_ledger", "contribution_suppressed", "contribution_snapshot_build_totals"])
      if (this.#tableExists(table) && this.#columnExists(table, "identity_kind"))
        this.#db.prepare(`DELETE FROM ${table} WHERE identity_kind='guest'`).run();
    this.#removeGuestContributionSchema();
    this.#db.exec("DROP TABLE IF EXISTS contribution_identity_links");
    this.#migrateAliasKeys();
    this.#migrateLeaderboardAvatars();
    const snapshotColumns = new Set((this.#db.pragma("table_info(contribution_snapshots)") as Array<{name:string}>).map(column => column.name));
    if (!snapshotColumns.has("memberships_json")) {
      this.#db.exec(`ALTER TABLE contribution_snapshots ADD COLUMN memberships_json TEXT NOT NULL DEFAULT '[]';
        DELETE FROM contribution_snapshots;
        DELETE FROM contribution_snapshot_build;
        DELETE FROM contribution_snapshot_build_totals;
        DELETE FROM contribution_snapshot_build_accounts;
        UPDATE contribution_snapshot_meta SET revision=revision+1 WHERE meta_key='public';`);
    }
    const ledgerColumns = new Set((this.#db.pragma("table_info(contribution_ledger)") as Array<{name:string}>).map(column => column.name));
    if (!ledgerColumns.has("job_id")) this.#db.exec("ALTER TABLE contribution_ledger ADD COLUMN job_id TEXT");
    if (!ledgerColumns.has("execution_id")) this.#db.exec("ALTER TABLE contribution_ledger ADD COLUMN execution_id TEXT");
    if (!ledgerColumns.has("credit_unit_id")) this.#db.exec("ALTER TABLE contribution_ledger ADD COLUMN credit_unit_id TEXT");
    const pendingColumns = new Set((this.#db.pragma("table_info(contribution_pending)") as Array<{name:string}>).map(column => column.name));
    if (!pendingColumns.has("credit_unit_id")) this.#db.exec("ALTER TABLE contribution_pending ADD COLUMN credit_unit_id TEXT");
    this.#db.exec("CREATE UNIQUE INDEX IF NOT EXISTS contribution_ledger_credit_unit ON contribution_ledger(credit_unit_id) WHERE adjustment_of IS NULL AND credit_unit_id IS NOT NULL");
    if (this.#tableExists("accounts")) this.#db.exec("CREATE INDEX IF NOT EXISTS accounts_by_robohash_id ON accounts(robohash_id)");
    this.#backfillDailyCredit();
    this.#restartLedgerSnapshotBuild();
  }
  /** A build started by the ledger-scanning refresh cannot resume from daily totals; start it again. */
  #restartLedgerSnapshotBuild(): void {
    this.#db.transaction(() => {
      if (this.#db.prepare("SELECT 1 FROM contribution_profile_meta WHERE meta_key='snapshot_from_daily_totals_v1'").get()) return;
      this.#db.exec("DELETE FROM contribution_snapshot_build; DELETE FROM contribution_snapshot_build_totals; DELETE FROM contribution_snapshot_build_accounts;");
      this.#db.prepare("INSERT INTO contribution_profile_meta(meta_key,value) VALUES('snapshot_from_daily_totals_v1','done')").run();
    }).immediate();
  }
  /** Fold ledger history recorded before Proposal 045 into the daily rollup, once. */
  #backfillDailyCredit(): void {
    this.#db.transaction(() => {
      if (this.#db.prepare("SELECT 1 FROM contribution_profile_meta WHERE meta_key='daily_credit_backfill_v1'").get()) return;
      const rows = this.#db.prepare(`SELECT identity_key, occurred_at_ms, category, amount FROM contribution_ledger
        WHERE identity_key LIKE 'account:%' ORDER BY rowid`).iterate() as IterableIterator<{identity_key:string;occurred_at_ms:number;category:string;amount:string}>;
      const totals = new Map<string, { accountId: string; day: number; search: bigint; validation: bigint }>();
      for (const row of rows) {
        const accountId = row.identity_key.slice("account:".length), day = utcDay(row.occurred_at_ms), key = `${accountId}\0${day}`;
        const total = totals.get(key) ?? { accountId, day, search: 0n, validation: 0n };
        if (row.category === "search") total.search += BigInt(row.amount); else total.validation += BigInt(row.amount);
        totals.set(key, total);
      }
      const upsert = this.#db.prepare(`INSERT INTO contribution_daily_totals(account_id,day,search,validation,ranges) VALUES(?,?,?,?,0)
        ON CONFLICT(account_id,day) DO UPDATE SET search=excluded.search,validation=excluded.validation`);
      for (const total of totals.values()) upsert.run(total.accountId, total.day, total.search.toString(), total.validation.toString());
      this.#db.prepare("INSERT INTO contribution_profile_meta(meta_key,value) VALUES('daily_credit_backfill_v1','done')").run();
    }).immediate();
  }
  #addDailyCredit(identityKeyValue: string, occurredAtMs: number, category: string, amount: bigint): void {
    if (!identityKeyValue.startsWith("account:")) return;
    const accountId = identityKeyValue.slice("account:".length), day = utcDay(occurredAtMs);
    const row = this.#db.prepare("SELECT search, validation FROM contribution_daily_totals WHERE account_id=? AND day=?").get(accountId, day) as {search:string;validation:string}|undefined;
    const search = BigInt(row?.search ?? "0") + (category === "search" ? amount : 0n);
    const validation = BigInt(row?.validation ?? "0") + (category === "validation" ? amount : 0n);
    this.#db.prepare(`INSERT INTO contribution_daily_totals(account_id,day,search,validation,ranges) VALUES(?,?,?,?,0)
      ON CONFLICT(account_id,day) DO UPDATE SET search=excluded.search,validation=excluded.validation`).run(accountId, day, search.toString(), validation.toString());
  }
  #tableExists(table: string): boolean {
    return !!this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  }
  #columnExists(table: string, column: string): boolean {
    return (this.#db.pragma(`table_info("${table.replaceAll('"','""')}")`) as Array<{name:string}>).some(row => row.name === column);
  }
  #removeGuestContributionSchema(): void {
    for (const table of ["contribution_pending", "contribution_ledger", "contribution_suppressed", "contribution_snapshot_build_totals"]) {
      const definition = this.#db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table) as {sql:string} | undefined;
      if (!definition?.sql || !definition.sql.includes("guest")) continue;
      const rebuilt = definition.sql.replace(/CHECK\s*\(\s*identity_kind\s+IN\s*\([^)]*\)\s*\)/gi, "CHECK(identity_kind = 'account')");
      if (rebuilt === definition.sql) continue;
      const oldTable = `${table}_with_guest_schema`;
      const columns = (this.#db.pragma(`table_info("${table}")`) as Array<{name:string}>).map(row => row.name);
      this.#db.transaction(() => {
        this.#db.exec(`ALTER TABLE "${table}" RENAME TO "${oldTable}"`);
        this.#db.exec(rebuilt);
        this.#db.exec(`INSERT INTO "${table}" (${columns.map(name => `"${name}"`).join(",")}) SELECT ${columns.map(name => `"${name}"`).join(",")} FROM "${oldTable}"`);
        this.#db.exec(`DROP TABLE "${oldTable}"`);
      }).immediate();
    }
  }

  close(): void { this.#db.close(); }

  async recordPending(e: ContributionEvidence): Promise<"recorded" | "already-recorded"> {
    validateEvidence(e);
    const key = identityKey(e.contributor); const prior = this.#db.prepare("SELECT * FROM contribution_pending WHERE event_id = ?").get(e.eventId) as any;
    if (prior) { if (!samePending(prior, e, key)) throw new RangeError("pending contribution event ID conflicts with prior evidence"); return "already-recorded"; }
    const award = this.#db.prepare("SELECT * FROM contribution_ledger WHERE source_event_id = ?").get(e.eventId) as any;
      if (award) {
      if (award.credit_unit_id === e.creditUnitId && award.job_id === e.jobId && award.execution_id === e.executionId && award.identity_key === key && award.category === e.category &&
          award.occurred_at_ms === e.occurredAtMs && award.weight_version === e.assignedWeightVersion && award.amount === e.assignedAmount &&
          award.policy_version === e.assurancePolicyVersion && award.evidence_refs_json === JSON.stringify(e.assuranceEvidenceRefs)) return "already-recorded";
      throw new RangeError("contribution event ID conflicts with prior immutable evidence");
    }
    this.#db.prepare(`INSERT INTO contribution_pending (event_id,job_id,execution_id,identity_key,identity_kind,category,occurred_at_ms,weight_version,assigned_amount,policy_version,evidence_refs_json,credit_unit_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(e.eventId, e.jobId, e.executionId, key, e.contributor.kind, e.category, e.occurredAtMs,
        e.assignedWeightVersion, e.assignedAmount, e.assurancePolicyVersion, JSON.stringify(e.assuranceEvidenceRefs), e.creditUnitId);
    return "recorded";
  }

  async award(e: ContributionEvidence, ledgerEventId: string, acceptedPolicyVersion: string): Promise<"awarded" | "already-awarded"> {
    validateEvidence(e);
    if (!e.assignedWeightVersion || e.assignedAmount === null || !e.assurancePolicyVersion || e.assurancePolicyVersion !== acceptedPolicyVersion || !e.assuranceEvidenceRefs.length)
      throw new RangeError("award requires preassigned integer weight and accepted assurance evidence");
    integerAmount(e.assignedAmount, true);
    const key = identityKey(e.contributor); const amount = e.assignedAmount; const refs = JSON.stringify(e.assuranceEvidenceRefs);
    return this.#db.transaction(() => {
      const pending = this.#db.prepare("SELECT * FROM contribution_pending WHERE event_id = ?").get(e.eventId) as any;
      if (pending && !samePending(pending, e, key)) throw new RangeError("award evidence conflicts with previously recorded pending work");
      const prior = this.#db.prepare("SELECT * FROM contribution_ledger WHERE source_event_id = ? OR ledger_event_id = ? OR (credit_unit_id = ? AND adjustment_of IS NULL)").get(e.eventId, ledgerEventId, e.creditUnitId) as any;
      if (prior) {
        if (prior.source_event_id === e.eventId && prior.ledger_event_id === ledgerEventId && prior.identity_key === key &&
            prior.category === e.category && prior.amount === amount && prior.policy_version === acceptedPolicyVersion && prior.weight_version === e.assignedWeightVersion &&
            prior.job_id === e.jobId && prior.execution_id === e.executionId && prior.credit_unit_id === e.creditUnitId && prior.occurred_at_ms === e.occurredAtMs && prior.evidence_refs_json === refs)
          return "already-awarded";
        throw new RangeError("ledger event ID or source event ID conflicts with prior award");
      }
      this.#db.prepare(`INSERT INTO contribution_ledger (ledger_event_id,source_event_id,adjustment_of,identity_key,identity_kind,category,amount,job_id,execution_id,occurred_at_ms,weight_version,policy_version,evidence_refs_json,credit_unit_id)
        VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(ledgerEventId, e.eventId, key, e.contributor.kind, e.category, amount, e.jobId, e.executionId, e.occurredAtMs, e.assignedWeightVersion, acceptedPolicyVersion, refs, e.creditUnitId);
      this.#addDailyCredit(key, e.occurredAtMs, e.category, BigInt(amount));
      this.#db.prepare("DELETE FROM contribution_pending WHERE event_id = ?").run(e.eventId);
      return "awarded";
    }).immediate();
  }

  async adjust(input: { ledgerEventId: string; sourceEventId: string; adjustmentOf: string; contributor: ContributionIdentity;
    category: "search" | "validation"; amount: string; occurredAtMs: number; evidenceRefs: string[] }): Promise<"recorded" | "already-recorded"> {
    integerAmount(input.amount); validateIdentity(input.contributor);
    const key = identityKey(input.contributor); const refs = JSON.stringify(input.evidenceRefs);
    return this.#db.transaction(() => {
      const base = this.#db.prepare("SELECT identity_key, category, policy_version, weight_version FROM contribution_ledger WHERE ledger_event_id = ?").get(input.adjustmentOf) as any;
      if (!base) throw new RangeError("adjustment target does not exist");
      if (base.identity_key !== key || base.category !== input.category) throw new RangeError("adjustment must preserve contributor and category");
      const existing = this.#db.prepare("SELECT * FROM contribution_ledger WHERE source_event_id = ? OR ledger_event_id = ?").get(input.sourceEventId, input.ledgerEventId) as any;
      if (existing) {
        if (existing.source_event_id === input.sourceEventId && existing.ledger_event_id === input.ledgerEventId && existing.adjustment_of === input.adjustmentOf &&
            existing.identity_key === key && existing.category === input.category && existing.amount === input.amount && existing.occurred_at_ms === input.occurredAtMs &&
            existing.evidence_refs_json === refs) return "already-recorded";
        throw new RangeError("adjustment event ID conflicts with prior ledger event");
      }
      this.#db.prepare(`INSERT INTO contribution_ledger (ledger_event_id,source_event_id,adjustment_of,identity_key,identity_kind,category,amount,job_id,execution_id,occurred_at_ms,weight_version,policy_version,evidence_refs_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)`)
        .run(input.ledgerEventId, input.sourceEventId, input.adjustmentOf, key, input.contributor.kind, input.category, input.amount,
          input.occurredAtMs, base.weight_version, base.policy_version, refs);
      this.#addDailyCredit(key, input.occurredAtMs, input.category, BigInt(input.amount));
      return "recorded";
    }).immediate();
  }

  async setAlias(accountId: string, alias: string | null, optedIn: boolean): Promise<void> {
    this.#db.transaction(() => {
      const prior = this.#db.prepare("SELECT deleted FROM contribution_aliases WHERE account_id=?").get(accountId) as {deleted:number}|undefined;
      const suppressed = this.#db.prepare("SELECT 1 FROM contribution_suppressed WHERE identity_key=?").get(`account:${accountId}`);
      if (prior?.deleted || suppressed) throw new RangeError("a suppressed account cannot set or change its alias");
      const displayAlias = alias?.trim() ?? null;
      const aliasKey = displayAlias === null ? null : normalizedAliasKey(displayAlias);
      if (aliasKey !== null) {
        const owner = this.#db.prepare("SELECT account_id FROM contribution_aliases WHERE alias_key=? AND account_id<>?").get(aliasKey, accountId) as {account_id:string}|undefined;
        if (owner) throw new RangeError("That alias is already in use. Please choose another alias.");
      }
      this.#db.prepare(`INSERT INTO contribution_aliases(account_id,alias,alias_key,opted_in,deleted) VALUES(?,?,?,?,0)
        ON CONFLICT(account_id) DO UPDATE SET alias=excluded.alias,alias_key=excluded.alias_key,opted_in=excluded.opted_in`)
        .run(accountId, displayAlias, aliasKey, optedIn ? 1 : 0);
      this.#invalidateSnapshot();
    }).immediate();
  }
  async readAlias(accountId: string): Promise<ContributionAlias> {
    const row = this.#db.prepare("SELECT alias,opted_in,deleted FROM contribution_aliases WHERE account_id=?")
      .get(accountId) as {alias:string|null;opted_in:number;deleted:number}|undefined;
    return { accountId, alias: row?.alias ?? null, optedIn: row?.opted_in === 1, deleted: row?.deleted === 1 };
  }
  async suppressContributor(identity: ContributionIdentity): Promise<void> {
    validateIdentity(identity); const key = identityKey(identity);
    this.#db.transaction(() => {
      this.#db.prepare("INSERT OR IGNORE INTO contribution_suppressed VALUES (?, ?)").run(key, identity.kind);
      if (identity.kind === "account") {
        this.#db.prepare(`INSERT INTO contribution_aliases(account_id,alias,alias_key,opted_in,deleted) VALUES(?,NULL,NULL,0,1)
          ON CONFLICT(account_id) DO UPDATE SET deleted=1,opted_in=0,alias=NULL,alias_key=NULL`).run(identity.accountId);
      }
      this.#invalidateSnapshot();
    }).immediate();
  }

  /** Profiles are public unless the owner chooses private (Proposal 045). */
  setProfilePrivate(accountId: string, profilePrivate: boolean, nowMs = Date.now()): void {
    if (typeof accountId !== "string" || !accountId) throw new TypeError("accountId must be a non-empty string");
    this.#db.prepare(`INSERT INTO contribution_profile_settings(account_id,profile_private,updated_at_ms) VALUES(?,?,?)
      ON CONFLICT(account_id) DO UPDATE SET profile_private=excluded.profile_private,updated_at_ms=excluded.updated_at_ms`)
      .run(accountId, profilePrivate ? 1 : 0, nowMs);
  }
  readProfilePrivate(accountId: string): boolean {
    const row = this.#db.prepare("SELECT profile_private FROM contribution_profile_settings WHERE account_id=?").get(accountId) as {profile_private:number}|undefined;
    return row?.profile_private === 1;
  }
  /** What others see for this account: private when the owner chose it or the account is suppressed. */
  readEffectiveProfilePrivate(accountId: string): boolean {
    return this.readProfilePrivate(accountId) || this.#isSuppressed(accountId);
  }
  #isSuppressed(accountId: string): boolean {
    return !!this.#db.prepare("SELECT 1 FROM contribution_suppressed WHERE identity_key=?").get(`account:${accountId}`);
  }

  /**
   * Read a contributor profile by its public avatar seed. Visibility is checked
   * against current rows on every call; rank and totals come from the profile
   * snapshot published with the leaderboard, so both pages agree.
   */
  readContributorProfile(robohashId: string, viewerAccountId: string | undefined, nowMs = Date.now()): ContributorProfileRead {
    return this.#db.transaction((): ContributorProfileRead => {
      const account = this.#tableExists("accounts")
        ? this.#db.prepare("SELECT account_id FROM accounts WHERE robohash_id=?").get(robohashId) as {account_id:string}|undefined
        : undefined;
      if (!account) return { kind: "not-found" };
      const accountId = account.account_id;
      const suppressed = this.#isSuppressed(accountId);
      const ownerChosePrivate = this.readProfilePrivate(accountId);
      const isOwner = viewerAccountId === accountId;
      // Suppression shows everyone, the owner included, the same private page.
      if (suppressed || (ownerChosePrivate && !isOwner)) return { kind: "private", robohashId };
      const snapshot = this.#db.prepare("SELECT refreshed_at_ms FROM contribution_snapshots WHERE snapshot_key='public'").get() as {refreshed_at_ms:number}|undefined;
      if (!snapshot) return { kind: "not-ready" };
      const alias = this.#db.prepare("SELECT alias FROM contribution_aliases WHERE account_id=? AND opted_in=1 AND deleted=0 AND alias IS NOT NULL")
        .get(accountId) as {alias:string}|undefined;
      const standing = this.#db.prepare("SELECT * FROM contribution_profile_snapshot WHERE account_id=?").get(accountId) as any;
      const rankedContributors = (this.#db.prepare("SELECT COUNT(*) AS count FROM contribution_profile_snapshot").get() as {count:number}).count;
      const today = utcDay(nowMs);
      const activity = this.#db.prepare("SELECT MIN(day) AS first_day, MAX(day) AS last_day FROM contribution_daily_totals WHERE account_id=? AND (ranges>0 OR search<>'0' OR validation<>'0')")
        .get(accountId) as {first_day:number|null;last_day:number|null};
      return {
        kind: "full", accountId, robohashId, alias: alias?.alias ?? null,
        ownerViewOfPrivate: ownerChosePrivate && isOwner,
        refreshedAtMs: snapshot.refreshed_at_ms,
        ranked: !!standing, lifetimeRank: standing?.lifetime_rank ?? 0, rankedContributors,
        lifetime: values(BigInt(standing?.search ?? 0), BigInt(standing?.validation ?? 0)),
        last30Days: values(BigInt(standing?.recent_search ?? 0), BigInt(standing?.recent_validation ?? 0)),
        ranges: this.#rangeStatus(accountId),
        firstActiveYearMonth: activity.first_day === null ? null : yearMonth(activity.first_day),
        recency: activity.last_day === null ? "none" : today - activity.last_day <= 0 ? "today"
          : today - activity.last_day < 7 ? "this-week" : today - activity.last_day < 30 ? "this-month" : "earlier",
        weekly: this.#weeklyActivity(accountId, today),
      };
    }).deferred();
  }
  /** The account page's range-status counters, summed across campaigns (Proposal 046). */
  #rangeStatus(accountId: string): ProfileRangeStatus {
    if (!this.#tableExists("account_range_status")) return { validated: 0, beingChecked: 0, underReview: 0, notAccepted: 0 };
    return readRangeStatus(this.#db, accountId);
  }
  /** Credit and submitted ranges per UTC week (Monday start) for the last 26 weeks, oldest first. */
  #weeklyActivity(accountId: string, today: number): ProfileWeek[] {
    const currentWeek = today - mondayOffset(today), firstWeek = currentWeek - (PROFILE_ACTIVITY_WEEKS - 1) * 7;
    const weeks = Array.from({ length: PROFILE_ACTIVITY_WEEKS }, (_, index) => ({ weekStartDay: firstWeek + index * 7, search: 0n, validation: 0n, ranges: 0 }));
    const rows = this.#db.prepare("SELECT day, search, validation, ranges FROM contribution_daily_totals WHERE account_id=? AND day>=? AND day<=?")
      .all(accountId, firstWeek, today) as Array<{day:number;search:string;validation:string;ranges:number}>;
    for (const row of rows) {
      const week = weeks[Math.floor((row.day - firstWeek) / 7)];
      if (!week) continue;
      week.search += BigInt(row.search); week.validation += BigInt(row.validation); week.ranges += row.ranges;
    }
    return weeks.map(week => ({ weekStartDay: week.weekStartDay, ...values(week.search, week.validation), ranges: week.ranges }));
  }

  async refreshSnapshot(options: SnapshotOptions): Promise<ContributionSnapshot> {
    const begin = this.#db.prepare(`INSERT OR IGNORE INTO contribution_snapshot_build(build_key,phase,last_rowid,max_rowid,cursor,top_rows_json,now_ms,limit_rows,revision)
      SELECT 'public','events',0,0,'','[]',?,?,revision FROM contribution_snapshot_meta WHERE meta_key='public'`);
    begin.run(options.nowMs, options.limit ?? 100);
    // The snapshot sums contribution_daily_totals, which stays one row per
    // account per day, instead of rescanning the whole ledger (Proposal 046).
    let build = this.#buildState(); let budget = CONTRIBUTION_SNAPSHOT_REFRESH_MAX_EVENTS;
    while (build && budget > 0) {
      if (build.phase === "events") {
        // The cursor is "day:account"; the day is digits, so the first colon separates them.
        const separator = build.cursor.indexOf(":");
        const afterDay = separator < 0 ? -1 : Number(build.cursor.slice(0, separator));
        const afterAccount = separator < 0 ? "" : build.cursor.slice(separator + 1);
        const rows = this.#db.prepare(`SELECT account_id, day, search, validation FROM contribution_daily_totals
            WHERE account_id>? OR (account_id=? AND day>?) ORDER BY account_id, day LIMIT ?`)
          .all(afterAccount, afterAccount, afterDay, Math.min(budget, 1000)) as Array<{account_id:string;day:number;search:string;validation:string}>;
        if (!rows.length) { this.#db.prepare("UPDATE contribution_snapshot_build SET phase='owners',cursor='' WHERE build_key='public'").run(); build = this.#buildState(); continue; }
        // "Recent" is the last 30 whole UTC days, the granularity of the daily totals.
        const recentFromDay = utcDay(build.now_ms - 30 * 86400000);
        const save = this.#db.transaction(() => {
          for (const total of rows) {
            const key = `account:${total.account_id}`, recent = total.day >= recentFromDay;
            if (total.search !== "0") this.#addBuildTotal(key, "account", "search", BigInt(total.search), recent);
            if (total.validation !== "0") this.#addBuildTotal(key, "account", "validation", BigInt(total.validation), recent);
          }
          const last = rows.at(-1)!;
          this.#db.prepare("UPDATE contribution_snapshot_build SET cursor=? WHERE build_key='public'").run(`${last.day}:${last.account_id}`);
        }); save(); budget -= rows.length; build = this.#buildState(); continue;
      }
      if (build.phase === "owners") {
        const rows = this.#db.prepare("SELECT * FROM contribution_snapshot_build_totals WHERE identity_key>? ORDER BY identity_key LIMIT ?")
          .all(build.cursor, Math.min(budget, 1000)) as Array<any>;
        if (!rows.length) { this.#db.prepare("UPDATE contribution_snapshot_build SET phase='rank',cursor='' WHERE build_key='public'").run(); build = this.#buildState(); continue; }
        const save = this.#db.transaction(() => {
          for (const source of rows) {
            if (this.#db.prepare("SELECT 1 FROM contribution_suppressed WHERE identity_key=?").get(source.identity_key)) continue;
            const owner = source.identity_key.slice("account:".length);
            if (this.#db.prepare("SELECT 1 FROM contribution_suppressed WHERE identity_key=?").get(`account:${owner}`)) continue;
            const account = this.#db.prepare("SELECT robohash_id FROM accounts WHERE account_id=?").get(owner) as {robohash_id:string}|undefined;
            if (!account?.robohash_id) continue;
            const alias = this.#db.prepare("SELECT alias FROM contribution_aliases WHERE account_id=? AND opted_in=1 AND deleted=0 AND alias IS NOT NULL").get(owner) as {alias:string}|undefined;
            this.#addAccountBuildTotal(owner, alias?.alias ?? NO_ALIAS_SELECTED, !!alias, account.robohash_id, source);
          }
          this.#db.prepare("UPDATE contribution_snapshot_build SET cursor=? WHERE build_key='public'").run(rows.at(-1)!.identity_key);
        }); save(); budget -= rows.length; build = this.#buildState(); continue;
      }
      if (build.phase === "profiles") {
        // Stage every ranked account so profiles outside the top N get an
        // exact rank with the leaderboard's comparator at publish time.
        const rows = this.#db.prepare("SELECT * FROM contribution_snapshot_build_accounts WHERE account_id>? ORDER BY account_id LIMIT ?")
          .all(build.cursor, Math.min(budget, 1000)) as Array<any>;
        if (!rows.length) { this.#publishBuild(build); build = undefined; break; }
        this.#db.transaction(() => {
          const stage = this.#db.prepare(`INSERT INTO contribution_profile_build(account_id,alias,robohash_id,search,validation,recent_search,recent_validation)
            VALUES(?,?,?,?,?,?,?) ON CONFLICT(account_id) DO UPDATE SET alias=excluded.alias,robohash_id=excluded.robohash_id,search=excluded.search,
            validation=excluded.validation,recent_search=excluded.recent_search,recent_validation=excluded.recent_validation`);
          for (const row of rows) stage.run(row.account_id, row.alias, row.robohash_id, row.search, row.validation, row.recent_search, row.recent_validation);
          this.#db.prepare("UPDATE contribution_snapshot_build SET cursor=? WHERE build_key='public'").run(rows.at(-1)!.account_id);
        }).immediate();
        budget -= rows.length; build = this.#buildState(); continue;
      }
      const rows = this.#db.prepare("SELECT * FROM contribution_snapshot_build_accounts WHERE account_id>? ORDER BY account_id LIMIT ?")
        .all(build.cursor, Math.min(budget, 1000)) as Array<any>;
      if (!rows.length) {
        this.#db.prepare("DELETE FROM contribution_profile_build").run();
        this.#db.prepare("UPDATE contribution_snapshot_build SET phase='profiles',cursor='' WHERE build_key='public'").run();
        build = this.#buildState(); continue;
      }
      const top = JSON.parse(build.top_rows_json) as any[];
      for (const row of rows) {
        top.push({ accountId:row.account_id, alias:row.alias, aliasSelected:row.alias_selected, robohash_id:row.robohash_id,
          search:row.search, validation:row.validation, recentSearch:row.recent_search, recentValidation:row.recent_validation });
        top.sort((a,b) => compareTotals(a,b)); if (top.length > build.limit_rows) top.pop();
      }
      this.#db.prepare("UPDATE contribution_snapshot_build SET cursor=?,top_rows_json=? WHERE build_key='public'").run(rows.at(-1)!.account_id, JSON.stringify(top));
      budget -= rows.length; build = this.#buildState();
    }
    return await this.readSnapshot(options.limit ?? 100) ?? { refreshedAtMs: 0, rows: [] };
  }
  async readSnapshot(limit = 100): Promise<ContributionSnapshot | undefined> {
    const row = this.#db.prepare("SELECT refreshed_at_ms,rows_json FROM contribution_snapshots WHERE snapshot_key='public'").get() as any;
    if (!row) return undefined;
    const rows = (JSON.parse(row.rows_json) as PublicContributionRow[]).slice(0, limit).map((r, i) => ({ ...r, rank: i + 1 }));
    return { refreshedAtMs: row.refreshed_at_ms, rows };
  }
  /** Private identity membership for the exact published ranks; never expose through public snapshot JSON. */
  readSnapshotMembership(limit = 20): Array<{ accountId: string; rank: number }> | undefined {
    const row = this.#db.prepare("SELECT memberships_json FROM contribution_snapshots WHERE snapshot_key='public'").get() as {memberships_json:string}|undefined;
    if (!row) return undefined;
    return (JSON.parse(row.memberships_json) as Array<{accountId:string;rank:number}>).slice(0, limit);
  }
  readSnapshotWithMembership(limit = 20): { snapshot: ContributionSnapshot | undefined; memberships: Array<{accountId:string;rank:number}> | undefined } {
    return this.#db.transaction(() => ({ snapshot: this.#readSnapshot(limit), memberships: this.#readSnapshotMembership(limit) })).deferred();
  }
  #readSnapshotMembership(limit: number): Array<{ accountId: string; rank: number }> | undefined {
    const row = this.#db.prepare("SELECT memberships_json FROM contribution_snapshots WHERE snapshot_key='public'").get() as {memberships_json:string}|undefined;
    return row ? (JSON.parse(row.memberships_json) as Array<{accountId:string;rank:number}>).slice(0, limit) : undefined;
  }
  #readSnapshot(limit: number): ContributionSnapshot | undefined {
    const row = this.#db.prepare("SELECT refreshed_at_ms,rows_json FROM contribution_snapshots WHERE snapshot_key='public'").get() as any;
    if (!row) return undefined;
    const rows = (JSON.parse(row.rows_json) as PublicContributionRow[]).slice(0, limit).map((r, i) => ({ ...r, rank: i + 1 }));
    return { refreshedAtMs: row.refreshed_at_ms, rows };
  }

  #migrateAliasKeys(): void {
    const columns = this.#db.pragma("table_info(contribution_aliases)") as Array<{name:string}>;
    const hasAliasKey = columns.some(column => column.name === "alias_key");
    const rows = this.#db.prepare("SELECT account_id,alias FROM contribution_aliases ORDER BY account_id").all() as Array<{account_id:string;alias:string|null}>;
    const normalizedRows = rows.map(row => {
      if (row.alias !== null && typeof row.alias !== "string") throw new TypeError("stored contribution alias is not text");
      return { accountId: row.account_id, aliasKey: row.alias === null ? null : normalizedAliasKey(row.alias) };
    });
    const owners = new Map<string,string[]>();
    for (const row of normalizedRows) if (row.aliasKey !== null) owners.set(row.aliasKey, [...(owners.get(row.aliasKey) ?? []), row.accountId]);
    const collisions = [...owners.values()].filter(accountIds => accountIds.length > 1);
    if (collisions.length) {
      throw new Error(`cannot enforce globally unique aliases until existing collisions are resolved; affected accounts: ${collisions.map(ids => ids.join(", ")).join("; ")}`);
    }
    this.#db.transaction(() => {
      if (!hasAliasKey) this.#db.exec("ALTER TABLE contribution_aliases ADD COLUMN alias_key TEXT");
      // Clear first so a key swap or stale partial migration cannot hit the unique index midway.
      this.#db.prepare("UPDATE contribution_aliases SET alias_key=NULL").run();
      const update = this.#db.prepare("UPDATE contribution_aliases SET alias_key=? WHERE account_id=?");
      for (const row of normalizedRows) if (row.aliasKey !== null) update.run(row.aliasKey, row.accountId);
      this.#db.exec("CREATE UNIQUE INDEX IF NOT EXISTS contribution_aliases_alias_key_unique ON contribution_aliases(alias_key)");
    }).immediate();
  }

  #migrateLeaderboardAvatars(): void {
    const columns = this.#db.pragma("table_info(contribution_snapshot_build_accounts)") as Array<{name:string}>;
    let changed = false;
    if (!columns.some(column => column.name === "alias_selected")) {
      this.#db.exec("ALTER TABLE contribution_snapshot_build_accounts ADD COLUMN alias_selected INTEGER NOT NULL DEFAULT 1 CHECK(alias_selected IN (0,1))");
      changed = true;
    }
    if (!columns.some(column => column.name === "robohash_id")) {
      this.#db.exec("ALTER TABLE contribution_snapshot_build_accounts ADD COLUMN robohash_id TEXT NOT NULL DEFAULT ''");
      changed = true;
    }
    if (changed) this.#invalidateSnapshot();
  }

  #buildState():any { return this.#db.prepare("SELECT * FROM contribution_snapshot_build WHERE build_key='public'").get(); }
  #invalidateSnapshot():void {
    this.#db.prepare("UPDATE contribution_snapshot_meta SET revision=revision+1 WHERE meta_key='public'").run();
    this.#db.prepare("DELETE FROM contribution_snapshots WHERE snapshot_key='public'").run();
    this.#db.prepare("DELETE FROM contribution_snapshot_build WHERE build_key='public'").run();
    this.#db.prepare("DELETE FROM contribution_snapshot_build_totals").run();
    this.#db.prepare("DELETE FROM contribution_snapshot_build_accounts").run();
    this.#db.prepare("DELETE FROM contribution_profile_snapshot").run();
    this.#db.prepare("DELETE FROM contribution_profile_build").run();
  }
  #addBuildTotal(key:string,kind:string,category:string,amount:bigint,recent:boolean):void {
    const row=this.#db.prepare("SELECT * FROM contribution_snapshot_build_totals WHERE identity_key=?").get(key) as any;
    const values={search:BigInt(row?.search??0),validation:BigInt(row?.validation??0),recent_search:BigInt(row?.recent_search??0),recent_validation:BigInt(row?.recent_validation??0)};
    if(category==="search"){values.search+=amount;if(recent)values.recent_search+=amount;}else{values.validation+=amount;if(recent)values.recent_validation+=amount;}
    this.#db.prepare(`INSERT INTO contribution_snapshot_build_totals VALUES(?,?,?,?,?,?) ON CONFLICT(identity_key) DO UPDATE SET
      identity_kind=excluded.identity_kind,search=excluded.search,validation=excluded.validation,recent_search=excluded.recent_search,recent_validation=excluded.recent_validation`)
      .run(key,kind,values.search.toString(),values.validation.toString(),values.recent_search.toString(),values.recent_validation.toString());
  }
  #addAccountBuildTotal(accountId:string,alias:string,aliasSelected:boolean,robohashId:string,source:any):void {
    const row=this.#db.prepare("SELECT * FROM contribution_snapshot_build_accounts WHERE account_id=?").get(accountId) as any;
    const values={search:BigInt(row?.search??0)+BigInt(source.search),validation:BigInt(row?.validation??0)+BigInt(source.validation),
      recent_search:BigInt(row?.recent_search??0)+BigInt(source.recent_search),recent_validation:BigInt(row?.recent_validation??0)+BigInt(source.recent_validation)};
    this.#db.prepare(`INSERT INTO contribution_snapshot_build_accounts(account_id,alias,alias_selected,robohash_id,search,validation,recent_search,recent_validation)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(account_id) DO UPDATE SET alias=excluded.alias,alias_selected=excluded.alias_selected,robohash_id=excluded.robohash_id,
      search=excluded.search,validation=excluded.validation,recent_search=excluded.recent_search,recent_validation=excluded.recent_validation`)
      .run(accountId,alias,aliasSelected?1:0,robohashId,values.search.toString(),values.validation.toString(),values.recent_search.toString(),values.recent_validation.toString());
  }
  #publishBuild(build:any):void {
    const rows=(JSON.parse(build.top_rows_json) as any[]).map((r,i)=>({rank:i+1,alias:r.alias,aliasSelected:r.aliasSelected === true || r.aliasSelected === 1 || r.alias_selected===1,
      robohashId:r.robohash_id,lifetime:values(BigInt(r.search),BigInt(r.validation)),last30Days:values(BigInt(r.recentSearch),BigInt(r.recentValidation))}));
    const memberships=(JSON.parse(build.top_rows_json) as any[]).map((r,i)=>({accountId:r.accountId,rank:i+1}));
    this.#db.transaction(()=>{
      const revision=(this.#db.prepare("SELECT revision FROM contribution_snapshot_meta WHERE meta_key='public'").get() as {revision:number}).revision;
      if(revision!==build.revision)return;
      this.#db.prepare(`INSERT INTO contribution_snapshots(snapshot_key,refreshed_at_ms,rows_json,memberships_json) VALUES('public',?,?,?) ON CONFLICT(snapshot_key) DO UPDATE SET refreshed_at_ms=excluded.refreshed_at_ms,rows_json=excluded.rows_json,memberships_json=excluded.memberships_json`)
        .run(build.now_ms,JSON.stringify(rows),JSON.stringify(memberships));
      // Profile standings use the same comparator as the top-N rows above.
      const staged=(this.#db.prepare("SELECT * FROM contribution_profile_build").all() as any[]).sort((a,b)=>compareTotals(a,b));
      this.#db.prepare("DELETE FROM contribution_profile_snapshot").run();
      const publishProfile=this.#db.prepare("INSERT INTO contribution_profile_snapshot(account_id,lifetime_rank,search,validation,recent_search,recent_validation) VALUES(?,?,?,?,?,?)");
      staged.forEach((r,i)=>publishProfile.run(r.account_id,i+1,r.search,r.validation,r.recent_search,r.recent_validation));
      this.#db.prepare("DELETE FROM contribution_profile_build").run();
      this.#db.prepare("DELETE FROM contribution_snapshot_build_totals").run(); this.#db.prepare("DELETE FROM contribution_snapshot_build_accounts").run();
      this.#db.prepare("DELETE FROM contribution_snapshot_build WHERE build_key='public'").run();
    }).immediate();
  }
}

function normalizedAliasKey(alias: string): string { return alias.trim().normalize("NFKC").toLowerCase(); }
function values(search: bigint, validation: bigint) { const s = search.toString(), v = validation.toString(); return { search: s, validation: v, total: (search + validation).toString() }; }
function compareTotals(a:any,b:any):number { const aa=BigInt(a.search)+BigInt(a.validation),bb=BigInt(b.search)+BigInt(b.validation); return aa>bb?-1:aa<bb?1:a.alias.localeCompare(b.alias,"en",{sensitivity:"base"}) || String(a.robohash_id??"").localeCompare(String(b.robohash_id??"")); }
function identityKey(i: ContributionIdentity): string { return `account:${i.accountId}`; }
/** Days to subtract to reach Monday. Day 0 (1970-01-01) was a Thursday. */
function mondayOffset(day: number): number { return ((day + 3) % 7 + 7) % 7; }
function yearMonth(day: number): number { const date = new Date(day * 86_400_000); return date.getUTCFullYear() * 100 + date.getUTCMonth() + 1; }
function samePending(row: any, e: ContributionEvidence, key: string): boolean {
  return row.credit_unit_id === e.creditUnitId && row.job_id === e.jobId && row.execution_id === e.executionId && row.identity_key === key && row.category === e.category &&
    row.occurred_at_ms === e.occurredAtMs && row.weight_version === e.assignedWeightVersion && row.assigned_amount === e.assignedAmount &&
    row.policy_version === e.assurancePolicyVersion && row.evidence_refs_json === JSON.stringify(e.assuranceEvidenceRefs);
}
