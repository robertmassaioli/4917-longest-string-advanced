import Database from "better-sqlite3";
import type { ContributionAlias, ContributionEvidence, ContributionIdentity, ContributionLedgerEvent, ContributionSnapshot,
  ContributionStore, PublicContributionRow, SnapshotOptions } from "../shared/contribution.ts";
import { integerAmount, validateEvidence, validateIdentity } from "../shared/contribution.ts";

/** Append-only contribution ledger and bounded public snapshot projection on the local SQLite database. */
export class SqliteContributionStore implements ContributionStore {
  readonly #db: Database.Database;
  constructor(path: string) {
    this.#db = new Database(path); this.#db.pragma("journal_mode = WAL"); this.#db.pragma("busy_timeout = 5000");
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS contribution_pending (
        event_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, execution_id TEXT NOT NULL, identity_key TEXT NOT NULL,
        identity_kind TEXT NOT NULL CHECK(identity_kind IN ('guest','account')), category TEXT NOT NULL CHECK(category IN ('search','validation')),
        occurred_at_ms INTEGER NOT NULL, weight_version TEXT, assigned_amount TEXT, policy_version TEXT, evidence_refs_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS contribution_ledger (
        ledger_event_id TEXT PRIMARY KEY, source_event_id TEXT NOT NULL UNIQUE, adjustment_of TEXT,
        identity_key TEXT NOT NULL, identity_kind TEXT NOT NULL CHECK(identity_kind IN ('guest','account')),
        category TEXT NOT NULL CHECK(category IN ('search','validation')), amount TEXT NOT NULL,
        occurred_at_ms INTEGER NOT NULL, weight_version TEXT, policy_version TEXT NOT NULL, evidence_refs_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS contribution_ledger_by_time ON contribution_ledger(occurred_at_ms);
      CREATE TABLE IF NOT EXISTS contribution_aliases (
        account_id TEXT PRIMARY KEY, alias TEXT, opted_in INTEGER NOT NULL CHECK(opted_in IN (0,1)), deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1))
      );
      CREATE TABLE IF NOT EXISTS contribution_identity_links (
        identity_key TEXT PRIMARY KEY, identity_kind TEXT NOT NULL, account_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS contribution_suppressed (
        identity_key TEXT PRIMARY KEY, identity_kind TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS contribution_snapshots (
        snapshot_key TEXT PRIMARY KEY CHECK(snapshot_key = 'public'), refreshed_at_ms INTEGER NOT NULL, rows_json TEXT NOT NULL
      );
    `);
  }
  close(): void { this.#db.close(); }

  async recordPending(e: ContributionEvidence): Promise<"recorded" | "already-recorded"> {
    validateEvidence(e);
    const key = identityKey(e.contributor); const prior = this.#db.prepare("SELECT * FROM contribution_pending WHERE event_id = ?").get(e.eventId) as any;
    if (prior) { if (!samePending(prior, e, key)) throw new RangeError("pending contribution event ID conflicts with prior evidence"); return "already-recorded"; }
    if (this.#db.prepare("SELECT 1 FROM contribution_ledger WHERE source_event_id = ?").get(e.eventId)) return "already-recorded";
    this.#db.prepare(`INSERT INTO contribution_pending VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(e.eventId, e.jobId, e.executionId, key, e.contributor.kind, e.category, e.occurredAtMs,
        e.assignedWeightVersion, e.assignedAmount, e.assurancePolicyVersion, JSON.stringify(e.assuranceEvidenceRefs));
    return "recorded";
  }

  async award(e: ContributionEvidence, ledgerEventId: string, acceptedPolicyVersion: string): Promise<"awarded" | "already-awarded"> {
    validateEvidence(e);
    if (!e.assignedWeightVersion || e.assignedAmount === null || !e.assurancePolicyVersion || e.assurancePolicyVersion !== acceptedPolicyVersion || !e.assuranceEvidenceRefs.length)
      throw new RangeError("award requires preassigned integer weight and accepted assurance evidence");
    integerAmount(e.assignedAmount, true);
    const key = identityKey(e.contributor); const amount = e.assignedAmount; const refs = JSON.stringify(e.assuranceEvidenceRefs);
    return this.#db.transaction(() => {
      const prior = this.#db.prepare("SELECT * FROM contribution_ledger WHERE source_event_id = ? OR ledger_event_id = ?").get(e.eventId, ledgerEventId) as any;
      if (prior) {
        if (prior.source_event_id === e.eventId && prior.ledger_event_id === ledgerEventId && prior.identity_key === key &&
            prior.category === e.category && prior.amount === amount && prior.policy_version === acceptedPolicyVersion && prior.weight_version === e.assignedWeightVersion)
          return "already-awarded";
        throw new RangeError("ledger event ID or source event ID conflicts with prior award");
      }
      this.#db.prepare(`INSERT INTO contribution_ledger (ledger_event_id,source_event_id,adjustment_of,identity_key,identity_kind,category,amount,occurred_at_ms,weight_version,policy_version,evidence_refs_json)
        VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(ledgerEventId, e.eventId, key, e.contributor.kind, e.category, amount, e.occurredAtMs, e.assignedWeightVersion, acceptedPolicyVersion, refs);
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
        if (existing.source_event_id === input.sourceEventId && existing.ledger_event_id === input.ledgerEventId && existing.adjustment_of === input.adjustmentOf && existing.amount === input.amount) return "already-recorded";
        throw new RangeError("adjustment event ID conflicts with prior ledger event");
      }
      this.#db.prepare(`INSERT INTO contribution_ledger (ledger_event_id,source_event_id,adjustment_of,identity_key,identity_kind,category,amount,occurred_at_ms,weight_version,policy_version,evidence_refs_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(input.ledgerEventId, input.sourceEventId, input.adjustmentOf, key, input.contributor.kind, input.category, input.amount,
          input.occurredAtMs, base.weight_version, base.policy_version, refs);
      return "recorded";
    }).immediate();
  }

  /** Call transactionally with account guest claiming; projection resolves linked guest events without copying ledger rows. */
  async linkGuestToAccount(guestId: string, accountId: string): Promise<void> {
    const key = identityKey({ kind: "guest", guestId });
    const prior = this.#db.prepare("SELECT account_id FROM contribution_identity_links WHERE identity_key = ?").get(key) as { account_id: string } | undefined;
    if (prior && prior.account_id !== accountId) throw new RangeError("guest contribution identity is already linked");
    this.#db.prepare("INSERT OR IGNORE INTO contribution_identity_links VALUES (?, 'guest', ?)").run(key, accountId);
  }
  async setAlias(accountId: string, alias: string | null, optedIn: boolean): Promise<void> {
    this.#db.prepare(`INSERT INTO contribution_aliases(account_id,alias,opted_in,deleted) VALUES(?,?,?,0)
      ON CONFLICT(account_id) DO UPDATE SET alias=excluded.alias,opted_in=excluded.opted_in`).run(accountId, alias, optedIn ? 1 : 0);
  }
  async suppressContributor(identity: ContributionIdentity): Promise<void> {
    validateIdentity(identity); const key = identityKey(identity);
    this.#db.transaction(() => {
      this.#db.prepare("INSERT OR IGNORE INTO contribution_suppressed VALUES (?, ?)").run(key, identity.kind);
      if (identity.kind === "account") this.#db.prepare("UPDATE contribution_aliases SET deleted=1,opted_in=0,alias=NULL WHERE account_id=?").run(identity.accountId);
    }).immediate();
  }

  async refreshSnapshot(options: SnapshotOptions): Promise<ContributionSnapshot> {
    const accountAliases = new Map((this.#db.prepare("SELECT account_id,alias FROM contribution_aliases WHERE opted_in=1 AND deleted=0")
      .all() as Array<{account_id:string;alias:string}>).map(row => [row.account_id, row.alias]));
    const links = new Map((this.#db.prepare("SELECT identity_key,account_id FROM contribution_identity_links").all() as Array<{identity_key:string;account_id:string}>)
      .map(row => [row.identity_key, row.account_id]));
    const suppressed = new Set((this.#db.prepare("SELECT identity_key FROM contribution_suppressed").all() as Array<{identity_key:string}>).map(row => row.identity_key));
    const aggregates = new Map<string, { alias:string; search:bigint; validation:bigint; recentSearch:bigint; recentValidation:bigint }>();
    const recentCutoff = options.nowMs - 30 * 24 * 60 * 60 * 1000;
    const events = this.#db.prepare("SELECT identity_key,identity_kind,category,amount,occurred_at_ms FROM contribution_ledger ORDER BY occurred_at_ms")
      .all() as Array<{identity_key:string;identity_kind:string;category:string;amount:string;occurred_at_ms:number}>;
    for (const event of events) {
      if (suppressed.has(event.identity_key)) continue;
      const accountId = links.get(event.identity_key) ?? (event.identity_kind === "account" ? event.identity_key.slice("account:".length) : undefined);
      if (!accountId) continue;
      const alias = accountAliases.get(accountId); if (!alias) continue;
      const total = aggregates.get(accountId) ?? { alias, search:0n, validation:0n, recentSearch:0n, recentValidation:0n };
      const amount = BigInt(event.amount);
      if (event.category === "search") { total.search += amount; if (event.occurred_at_ms >= recentCutoff) total.recentSearch += amount; }
      else { total.validation += amount; if (event.occurred_at_ms >= recentCutoff) total.recentValidation += amount; }
      aggregates.set(accountId, total);
    }
    const rows = [...aggregates.values()].sort((a,b) => (b.search+b.validation > a.search+a.validation ? 1 : b.search+b.validation < a.search+a.validation ? -1 : a.alias.localeCompare(b.alias, "en", { sensitivity:"base" })))
      .slice(0, options.limit ?? 100);
    const publicRows: PublicContributionRow[] = rows.map((row, index) => ({ rank: index + 1, alias: row.alias,
      lifetime: values(row.search, row.validation), last30Days: values(row.recentSearch, row.recentValidation) }));
    const snapshot = { refreshedAtMs: options.nowMs, rows: publicRows };
    this.#db.prepare(`INSERT INTO contribution_snapshots(snapshot_key,refreshed_at_ms,rows_json) VALUES('public',?,?)
      ON CONFLICT(snapshot_key) DO UPDATE SET refreshed_at_ms=excluded.refreshed_at_ms,rows_json=excluded.rows_json`)
      .run(snapshot.refreshedAtMs, JSON.stringify(snapshot.rows));
    return snapshot;
  }
  async readSnapshot(limit = 100): Promise<ContributionSnapshot | undefined> {
    const row = this.#db.prepare("SELECT refreshed_at_ms,rows_json FROM contribution_snapshots WHERE snapshot_key='public'").get() as any;
    if (!row) return undefined;
    const rows = (JSON.parse(row.rows_json) as PublicContributionRow[]).slice(0, limit).map((r, i) => ({ ...r, rank: i + 1 }));
    return { refreshedAtMs: row.refreshed_at_ms, rows };
  }
}

function values(search: bigint, validation: bigint) { const s = search.toString(), v = validation.toString(); return { search: s, validation: v, total: (search + validation).toString() }; }
function identityKey(i: ContributionIdentity): string { return `${i.kind}:${i.kind === "guest" ? i.guestId : i.accountId}`; }
function samePending(row: any, e: ContributionEvidence, key: string): boolean {
  return row.job_id === e.jobId && row.execution_id === e.executionId && row.identity_key === key && row.category === e.category &&
    row.occurred_at_ms === e.occurredAtMs && row.weight_version === e.assignedWeightVersion && row.assigned_amount === e.assignedAmount &&
    row.policy_version === e.assurancePolicyVersion && row.evidence_refs_json === JSON.stringify(e.assuranceEvidenceRefs);
}
