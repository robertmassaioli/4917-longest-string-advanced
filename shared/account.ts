/** Stable identity and session contracts for optional provider accounts. */
export type AccountProvider = "google" | "github";

export interface ProviderIdentity {
  provider: AccountProvider;
  /** Validated issuer URL from the provider's configured discovery metadata. */
  issuer: string;
  /** Immutable provider subject (`sub`), never an email or username. */
  subject: string;
}

export interface Account {
  accountId: string;
  /** Stable, randomly generated public seed used only to select this account's RoboHash avatar. */
  robohashId: string;
  identity: ProviderIdentity;
  createdAt: string;
}

/** Application authorization is keyed by the stable account ID, never provider metadata. */
export type AccountRole = "user" | "administrator";
export type TrustStatus = "untrusted" | "trusted";
export type CandidateAccess = "allowed" | "blocked";
export type AdminCapability =
  | "accounts.grant_admin"
  | "accounts.manage_admin_capabilities"
  | "accounts.set_trusted"
  | "campaign.block_candidates"
  | "campaign.manage"
  | "campaign.reset"
  | "validation.read"
  | "admin.audit.read";

export const ADMIN_CAPABILITIES: readonly AdminCapability[] = [
  "accounts.grant_admin", "accounts.manage_admin_capabilities", "accounts.set_trusted",
  "campaign.block_candidates", "campaign.manage", "campaign.reset", "validation.read", "admin.audit.read",
];

export interface AccountAuthorization {
  accountId: string;
  role: AccountRole;
  trustStatus: TrustStatus;
  candidateAccess: CandidateAccess;
  capabilities: AdminCapability[];
  authorizationVersion: number;
  trustChangedAt: string | null;
  trustChangedByAccountId: string | null;
  trustReason: string | null;
}

/** Account list projection may include a verified Better Auth email for administrator search. */
export interface AccountAuthorizationListItem extends AccountAuthorization { email?: string; }

export type AuthorizationChange = {
  actorAccountId: string;
  targetAccountId: string;
  reason: string;
  requestId: string;
  expectedVersion: number;
};

export interface AdminAuditEvent {
  eventId: string;
  actorAccountId: string;
  targetAccountId: string;
  action: "role.changed" | "trust.changed" | "candidate_access.changed" | "capabilities.changed" | "authorization.bootstrapped";
  oldValue: unknown;
  newValue: unknown;
  reason: string;
  requestId: string;
  createdAt: string;
}

export class AccountAuthorizationError extends Error {
  constructor(message = "administrator capability is required") { super(message); this.name = "AccountAuthorizationError"; }
}

/** Extended authorization persistence contract; kept separate from legacy account adapters. */
export interface AccountAuthorizationStore extends AccountStore {
  authorizationForAccount(accountId: string): Promise<AccountAuthorization>;
  setAccountRole(input: AuthorizationChange & { role: AccountRole }): Promise<AccountAuthorization>;
  setTrustStatus(input: AuthorizationChange & { trustStatus: TrustStatus }): Promise<AccountAuthorization>;
  setCandidateAccess(input: AuthorizationChange & { candidateAccess: CandidateAccess }): Promise<AccountAuthorization>;
  setAdminCapabilities(input: AuthorizationChange & { capabilities: AdminCapability[] }): Promise<AccountAuthorization>;
  ensureAuthorization(accountId: string, values: { role?: AccountRole; capabilities?: AdminCapability[]; actorAccountId?: string }): Promise<AccountAuthorization>;
  listAuthorizations(options?: { query?: string; limit?: number; cursor?: string }): Promise<{ accounts: AccountAuthorizationListItem[]; nextCursor: string | null }>;
  auditHistory(options?: { targetAccountId?: string; limit?: number; before?: string }): Promise<AdminAuditEvent[]>;
}

export interface AccountSession {
  accountId: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
}


/** Short-lived OAuth attempt. Only the state digest is used as its storage key. */
export interface OAuthLoginAttempt {
  stateHash: string;
  provider: AccountProvider;
  expectedOrigin: string;
  codeVerifier: string;
  nonce: string | null;
  expiresAtMs: number;
  consumedAtMs: number | null;
  targetAccountId?: string | null;
}
export interface OAuthLoginAttemptBinding {
  stateHash: string;
  provider: AccountProvider;
  expectedOrigin: string;
  nowMs: number;
  targetAccountId?: string | null;
}

/** Persistence boundary. Methods must be atomic and retries must be safe. */
export interface AccountStore {
  accountForProvider(identity: ProviderIdentity): Promise<Account | undefined>;
  linkProvider(identity: ProviderIdentity, accountId: string): Promise<void>;
  mergeAccounts(survivingAccountId: string, mergedAccountId: string, proof: ProviderIdentity): Promise<void>;
  createMergeChallenge(challenge: { tokenHash: string; survivingAccountId: string; mergedAccountId: string; proof: ProviderIdentity; expiresAtMs: number }): Promise<void>;
  consumeMergeChallenge(tokenHash: string, survivingAccountId: string, nowMs: number): Promise<{ mergedAccountId: string; proof: ProviderIdentity } | undefined>;
  readMergeChallenge(tokenHash: string, survivingAccountId: string, nowMs: number): Promise<{ mergedAccountId: string; proof: ProviderIdentity } | undefined>;
  createAccount(identity: ProviderIdentity, accountId: string): Promise<Account>;
  ensureBetterAuthAccount(userId: string, accountId: string): Promise<string>;
  accountForBetterAuthUser(userId: string): Promise<string | undefined>;
  robohashIdForAccount(accountId: string): Promise<string | undefined>;
  createAccountSession(tokenHash: string, accountId: string, expiresAtMs: number): Promise<AccountSession>;
  accountForSessionHash(tokenHash: string, nowMs: number): Promise<string | undefined>;
  revokeAccountSession(tokenHash: string, nowMs: number): Promise<boolean>;
  createOAuthLoginAttempt(attempt: OAuthLoginAttempt): Promise<void>;
  consumeOAuthLoginAttempt(binding: OAuthLoginAttemptBinding): Promise<OAuthLoginAttempt | undefined>;
}

export class AccountService {
  readonly #store: AccountStore;
  readonly #idFactory: () => string;
  readonly #clock: () => number;

  constructor(store: AccountStore, options: { idFactory?: () => string; clock?: () => number } = {}) {
    this.#store = store;
    this.#idFactory = options.idFactory ?? (() => crypto.randomUUID());
    this.#clock = options.clock ?? Date.now;
  }

  async accountForProvider(identity: ProviderIdentity): Promise<Account | undefined> {
    validateIdentity(identity);
    return this.#store.accountForProvider(identity);
  }

  async linkProvider(identity: ProviderIdentity, accountId: string): Promise<void> {
    validateIdentity(identity); required(accountId, "accountId");
    return this.#store.linkProvider(identity, accountId);
  }

  async mergeAccounts(survivingAccountId: string, mergedAccountId: string, proof: ProviderIdentity): Promise<void> {
    required(survivingAccountId, "survivingAccountId"); required(mergedAccountId, "mergedAccountId");
    validateIdentity(proof);
    if (survivingAccountId === mergedAccountId) throw new RangeError("accounts must be different to merge");
    await this.#store.mergeAccounts(survivingAccountId, mergedAccountId, proof);
  }

  async createMergeChallenge(challenge: { tokenHash: string; survivingAccountId: string; mergedAccountId: string; proof: ProviderIdentity; expiresAtMs: number }): Promise<void> {
    validateTokenHash(challenge.tokenHash); validateIdentity(challenge.proof);
    required(challenge.survivingAccountId, "survivingAccountId"); required(challenge.mergedAccountId, "mergedAccountId");
    if (challenge.survivingAccountId === challenge.mergedAccountId) throw new RangeError("accounts must be different to merge");
    checkedNow(challenge.expiresAtMs);
    await this.#store.createMergeChallenge(challenge);
  }

  async confirmMerge(tokenHash: string, survivingAccountId: string): Promise<void> {
    validateTokenHash(tokenHash); required(survivingAccountId, "survivingAccountId");
    const challenge = await this.#store.consumeMergeChallenge(tokenHash, survivingAccountId, checkedNow(this.#clock()));
    if (!challenge) throw new RangeError("merge review has expired or is invalid");
    await this.#store.mergeAccounts(survivingAccountId, challenge.mergedAccountId, challenge.proof);
  }

  async reviewMerge(tokenHash:string,survivingAccountId:string): Promise<{mergedAccountId:string;proof:ProviderIdentity}|undefined> {
    validateTokenHash(tokenHash); required(survivingAccountId,"survivingAccountId");
    return this.#store.readMergeChallenge(tokenHash,survivingAccountId,checkedNow(this.#clock()));
  }

  /** Provider retries resolve to the same account because identity is unique. */
  async signIn(identity: ProviderIdentity): Promise<Account> {
    validateIdentity(identity);
    const existing = await this.#store.accountForProvider(identity);
    if (existing) return existing;
    try { return await this.#store.createAccount(identity, this.#idFactory()); }
    catch (error) {
      const raced = await this.#store.accountForProvider(identity);
      if (raced) return raced;
      throw error;
    }
  }

  /** Create an application account mapping once a Better Auth user is verified. */
  async ensureBetterAuthAccount(userId: string): Promise<string> {
    required(userId, "userId");
    return this.#store.ensureBetterAuthAccount(userId, this.#idFactory());
  }

  async accountForBetterAuthUser(userId: string): Promise<string | undefined> {
    required(userId, "userId");
    return this.#store.accountForBetterAuthUser(userId);
  }

  async robohashIdForAccount(accountId: string): Promise<string | undefined> {
    required(accountId, "accountId");
    return this.#store.robohashIdForAccount(accountId);
  }

  async createSession(tokenHash: string, accountId: string, lifetimeMs: number): Promise<AccountSession> {
    validateTokenHash(tokenHash);
    required(accountId, "accountId");
    if (!Number.isSafeInteger(lifetimeMs) || lifetimeMs <= 0) throw new RangeError("session lifetime must be positive milliseconds");
    const now = checkedNow(this.#clock());
    return this.#store.createAccountSession(tokenHash, accountId, now + lifetimeMs);
  }

  async accountForSession(tokenHash: string): Promise<string | undefined> {
    if (!/^[a-f0-9]{64}$/.test(tokenHash)) return undefined;
    return this.#store.accountForSessionHash(tokenHash, checkedNow(this.#clock()));
  }

  async revokeSession(tokenHash: string): Promise<boolean> {
    validateTokenHash(tokenHash);
    return this.#store.revokeAccountSession(tokenHash, checkedNow(this.#clock()));
  }

  // Account authorization remains separate from login identity and survives
  // provider linking or account merges.
  authorizationForAccount(accountId: string): Promise<AccountAuthorization> { return this.#authorizationStore().authorizationForAccount(accountId); }
  async setAccountRole(input: AuthorizationChange & { role: AccountRole }): Promise<AccountAuthorization> {
    await this.#requireAdministratorCapability(input.actorAccountId, "accounts.grant_admin");
    return this.#authorizationStore().setAccountRole(input);
  }
  async setTrustStatus(input: AuthorizationChange & { trustStatus: TrustStatus }): Promise<AccountAuthorization> {
    await this.#requireAdministratorCapability(input.actorAccountId, "accounts.set_trusted");
    return this.#authorizationStore().setTrustStatus(input);
  }
  async setCandidateAccess(input: AuthorizationChange & { candidateAccess: CandidateAccess }): Promise<AccountAuthorization> {
    await this.#requireAdministratorCapability(input.actorAccountId, "campaign.block_candidates");
    return this.#authorizationStore().setCandidateAccess(input);
  }
  async setAdminCapabilities(input: AuthorizationChange & { capabilities: AdminCapability[] }): Promise<AccountAuthorization> {
    await this.#requireAdministratorCapability(input.actorAccountId, "accounts.manage_admin_capabilities");
    const [actor, target] = await Promise.all([this.authorizationForAccount(input.actorAccountId), this.authorizationForAccount(input.targetAccountId)]);
    const newlyGranted = input.capabilities.filter(capability => !target.capabilities.includes(capability));
    if (!newlyGranted.every(capability => actor.capabilities.includes(capability)))
      throw new AccountAuthorizationError("administrator cannot delegate a capability they do not hold");
    return this.#authorizationStore().setAdminCapabilities(input);
  }
  ensureAuthorization(accountId: string, values: { role?: AccountRole; capabilities?: AdminCapability[]; actorAccountId?: string }): Promise<AccountAuthorization> {
    return this.#authorizationStore().ensureAuthorization(accountId, values);
  }
  listAuthorizations(options?: { query?: string; limit?: number; cursor?: string }): ReturnType<AccountAuthorizationStore["listAuthorizations"]> {
    return this.#authorizationStore().listAuthorizations(options);
  }
  auditHistory(options?: { targetAccountId?: string; limit?: number; before?: string }): Promise<AdminAuditEvent[]> {
    return this.#authorizationStore().auditHistory(options);
  }

  #authorizationStore(): AccountAuthorizationStore {
    const store = this.#store as Partial<AccountAuthorizationStore>;
    if (typeof store.authorizationForAccount !== "function") throw new Error("account authorization is not supported by this persistence adapter");
    return store as AccountAuthorizationStore;
  }

  async #requireAdministratorCapability(accountId: string, capability: AdminCapability): Promise<void> {
    const authorization = await this.authorizationForAccount(accountId);
    if (authorization.role !== "administrator" || !authorization.capabilities.includes(capability))
      throw new AccountAuthorizationError();
  }
}

export function validateIdentity(identity: ProviderIdentity): void {
  if (!identity || !["google", "github"].includes(identity.provider)) throw new TypeError("unsupported provider");
  required(identity.issuer, "issuer");
  required(identity.subject, "subject");
}

export function validateTokenHash(hash: string): void {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new TypeError("tokenHash must be lowercase SHA-256 hex");
}

export function checkedNow(now: number): number {
  if (!Number.isSafeInteger(now) || now < 0) throw new RangeError("clock must return non-negative safe integer milliseconds");
  return now;
}

function required(value: string, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) throw new TypeError(`${field} must be a non-empty bounded string`);
  return value;
}
