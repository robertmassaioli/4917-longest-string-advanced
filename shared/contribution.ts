/** Contribution accounting contracts. Public leaderboard rows never contain contributor IDs. */
export type ContributionCategory = "search" | "validation";
export type ContributionState = "pending" | "awarded" | "suppressed";
export type ContributionIdentity = { kind: "guest"; guestId: string } | { kind: "account"; accountId: string };

export interface ContributionEvidence {
  eventId: string;
  /** Stable awardable work unit, shared by retries and any split child jobs. */
  creditUnitId: string;
  jobId: string;
  executionId: string;
  contributor: ContributionIdentity;
  category: ContributionCategory;
  occurredAtMs: number;
  /** Server-assigned before work dispatch. Null means no calibrated assignment exists. */
  assignedWeightVersion: string | null;
  /** Exact integer Credits in decimal notation; null while work is pending. */
  assignedAmount: string | null;
  assurancePolicyVersion: string | null;
  assuranceEvidenceRefs: string[];
}

export interface ContributionLedgerEvent {
  ledgerEventId: string;
  sourceEventId: string;
  contributor: ContributionIdentity;
  category: ContributionCategory;
  amount: string;
  occurredAtMs: number;
  adjustmentOf: string | null;
  evidenceRefs: string[];
}

export interface ContributionAlias { accountId: string; alias: string | null; optedIn: boolean; deleted: boolean; }
export const NO_ALIAS_SELECTED = "No alias selected";
export interface PublicContributionRow {
  rank: number;
  alias: string;
  aliasSelected: boolean;
  robohashId: string;
  lifetime: { search: string; validation: string; total: string };
  last30Days: { search: string; validation: string; total: string };
}
export interface ContributionSnapshot { refreshedAtMs: number; rows: PublicContributionRow[]; }
export interface SnapshotOptions { limit?: number; nowMs: number; }
export const CONTRIBUTION_SNAPSHOT_REFRESH_MAX_EVENTS = 10_000;

/** Stores immutable evidence, pending work and append-only awards/adjustments separately. */
export interface ContributionStore {
  recordPending(evidence: ContributionEvidence): Promise<"recorded" | "already-recorded">;
  award(evidence: ContributionEvidence, ledgerEventId: string, acceptedPolicyVersion: string): Promise<"awarded" | "already-awarded">;
  adjust(input: { ledgerEventId: string; sourceEventId: string; adjustmentOf: string; contributor: ContributionIdentity;
    category: ContributionCategory; amount: string; occurredAtMs: number; evidenceRefs: string[] }): Promise<"recorded" | "already-recorded">;
  readAlias(accountId: string): Promise<ContributionAlias>;
  setAlias(accountId: string, alias: string | null, optedIn: boolean): Promise<void>;
  suppressContributor(identity: ContributionIdentity): Promise<void>;
  refreshSnapshot(options: SnapshotOptions): Promise<ContributionSnapshot>;
  readSnapshot(limit?: number): Promise<ContributionSnapshot | undefined>;
  readSnapshotMembership?(limit?: number): Array<{ accountId: string; rank: number }> | undefined;
  readSnapshotWithMembership?(limit?: number): { snapshot: ContributionSnapshot | undefined; memberships: Array<{accountId:string;rank:number}> | undefined };
}

/** Only explicitly accepted assurance policies can finalize an award. Empty by default. */
export class ContributionService {
  readonly #store: ContributionStore;
  readonly #acceptedPolicies: ReadonlySet<string>;
  constructor(store: ContributionStore, options: { acceptedAssurancePolicyVersions?: readonly string[] } = {}) {
    this.#store = store;
    this.#acceptedPolicies = new Set(options.acceptedAssurancePolicyVersions ?? []);
  }
  recordPending(evidence: ContributionEvidence): Promise<"recorded" | "already-recorded"> {
    validateEvidence(evidence);
    return this.#store.recordPending(evidence);
  }
  async award(evidence: ContributionEvidence, ledgerEventId: string): Promise<"awarded" | "already-awarded" | "pending"> {
    validateEvidence(evidence); required(ledgerEventId, "ledgerEventId");
    const policy = evidence.assurancePolicyVersion;
    if (!policy || !this.#acceptedPolicies.has(policy) || !evidence.assuranceEvidenceRefs.length ||
        !evidence.assignedWeightVersion || evidence.assignedAmount === null) {
      await this.#store.recordPending(evidence);
      return "pending";
    }
    return this.#store.award(evidence, ledgerEventId, policy);
  }
  adjust(input: Parameters<ContributionStore["adjust"]>[0]) { return this.#store.adjust(validateAdjustment(input)); }
  readAlias(accountId: string) {
    required(accountId, "accountId");
    return this.#store.readAlias(accountId);
  }
  setAlias(accountId: string, alias: string | null, optedIn: boolean) {
    required(accountId, "accountId");
    if (alias !== null && (typeof alias !== "string" || alias.trim().length < 1 || alias.trim().length > 40 || /[<>\u0000-\u001f]/.test(alias)))
      throw new TypeError("alias must be 1-40 printable characters");
    return this.#store.setAlias(accountId, alias?.trim() ?? null, optedIn);
  }
  suppressContributor(identity: ContributionIdentity) { validateIdentity(identity); return this.#store.suppressContributor(identity); }
  refreshSnapshot(options: SnapshotOptions = { nowMs: Date.now() }) {
    checkedNow(options.nowMs);
    const limit = options.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new RangeError("snapshot limit must be between 1 and 500");
    return this.#store.refreshSnapshot({ limit, nowMs: options.nowMs });
  }
  readSnapshot(limit = 100) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new RangeError("snapshot limit must be between 1 and 500");
    return this.#store.readSnapshot(limit);
  }
  readSnapshotMembership(limit = 20) { return this.#store.readSnapshotMembership?.(limit); }
  readSnapshotWithMembership(limit = 20) { return this.#store.readSnapshotWithMembership?.(limit); }
}

export function validateEvidence(e: ContributionEvidence): void {
  required(e.eventId, "eventId"); required(e.creditUnitId, "creditUnitId"); required(e.jobId, "jobId"); required(e.executionId, "executionId"); validateIdentity(e.contributor);
  if (e.category !== "search" && e.category !== "validation") throw new TypeError("invalid contribution category");
  checkedNow(e.occurredAtMs);
  if (e.assignedWeightVersion !== null) required(e.assignedWeightVersion, "assignedWeightVersion");
  if (e.assignedAmount !== null && integerAmount(e.assignedAmount, true) < 0n) throw new RangeError("assigned amount must not be negative");
  if (e.assurancePolicyVersion !== null) required(e.assurancePolicyVersion, "assurancePolicyVersion");
  if (!Array.isArray(e.assuranceEvidenceRefs) || e.assuranceEvidenceRefs.length > 100) throw new TypeError("invalid assurance evidence refs");
  e.assuranceEvidenceRefs.forEach(ref => required(ref, "assuranceEvidenceRef"));
}
export function validateIdentity(identity: ContributionIdentity): void {
  if (!identity || (identity.kind !== "guest" && identity.kind !== "account")) throw new TypeError("invalid contributor identity");
  const value = identity.kind === "guest" ? identity.guestId : identity.accountId;
  required(value, "contributorId");
  if (value.length > 1800) throw new RangeError("contributor identity is too long for portable ledger keys");
}
export function integerAmount(value: string, allowZero = false): bigint {
  if (typeof value !== "string" || !/^-?(0|[1-9][0-9]*)$/.test(value)) throw new TypeError("amount must be an exact integer decimal string");
  const amount = BigInt(value);
  if (!allowZero && amount === 0n) throw new RangeError("amount must not be zero");
  return amount;
}
function validateAdjustment(input: Parameters<ContributionStore["adjust"]>[0]) {
  required(input.ledgerEventId, "ledgerEventId"); required(input.sourceEventId, "sourceEventId"); required(input.adjustmentOf, "adjustmentOf");
  validateIdentity(input.contributor); integerAmount(input.amount); checkedNow(input.occurredAtMs);
  if (input.category !== "search" && input.category !== "validation") throw new TypeError("invalid contribution category");
  if (!Array.isArray(input.evidenceRefs) || input.evidenceRefs.length > 100) throw new TypeError("invalid evidence refs");
  input.evidenceRefs.forEach(ref => required(ref, "evidenceRef"));
  return input;
}
function checkedNow(n: number): number { if (!Number.isSafeInteger(n) || n < 0) throw new RangeError("time must be a non-negative safe integer"); return n; }
function required(value: string, name: string): void { if (typeof value !== "string" || !value.trim() || value.length > 2048) throw new TypeError(`${name} must be a non-empty bounded string`); }
