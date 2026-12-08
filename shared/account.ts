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

export interface AccountSession {
  accountId: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

export interface AccountPrincipal { kind: "account"; accountId: string; }
export interface GuestPrincipal { kind: "guest"; guestId: string; }
export type HistoryPrincipal = AccountPrincipal | GuestPrincipal;
export interface GuestMembershipPage { guestIds: string[]; nextCursor: string | null; }

/** Short-lived OAuth attempt. Only the state digest is used as its storage key. */
export interface OAuthLoginAttempt {
  stateHash: string;
  provider: AccountProvider;
  expectedOrigin: string;
  guestId: string | null;
  guestSessionTokenHash: string | null;
  codeVerifier: string;
  nonce: string | null;
  expiresAtMs: number;
  consumedAtMs: number | null;
}
export interface OAuthLoginAttemptBinding {
  stateHash: string;
  provider: AccountProvider;
  expectedOrigin: string;
  guestId: string | null;
  guestSessionTokenHash: string | null;
  nowMs: number;
}

/** Persistence boundary. Methods must be atomic and retries must be safe. */
export interface AccountStore {
  accountForProvider(identity: ProviderIdentity): Promise<Account | undefined>;
  createAccount(identity: ProviderIdentity, accountId: string): Promise<Account>;
  ensureBetterAuthAccount(userId: string, accountId: string): Promise<string>;
  accountForBetterAuthUser(userId: string): Promise<string | undefined>;
  robohashIdForAccount(accountId: string): Promise<string | undefined>;
  createAccountSession(tokenHash: string, accountId: string, expiresAtMs: number): Promise<AccountSession>;
  accountForSessionHash(tokenHash: string, nowMs: number): Promise<string | undefined>;
  revokeAccountSession(tokenHash: string, nowMs: number): Promise<boolean>;
  claimGuest(guestId: string, accountId: string): Promise<"claimed" | "already-linked">;
  guestIdsForAccount(accountId: string, limit: number, cursor?: string): Promise<GuestMembershipPage>;
  accountForGuest(guestId: string): Promise<string | undefined>;
  guestExists(guestId: string): Promise<boolean>;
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

  async claimCurrentGuest(guestId: string, accountId: string): Promise<"claimed" | "already-linked"> {
    required(guestId, "guestId"); required(accountId, "accountId");
    return this.#store.claimGuest(guestId, accountId);
  }

  async guestMemberships(accountId: string, options: { limit?: number; cursor?: string } = {}): Promise<GuestMembershipPage> {
    required(accountId, "accountId");
    const limit = options.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError("membership page limit must be between 1 and 100");
    if (options.cursor !== undefined && (typeof options.cursor !== "string" || !options.cursor || options.cursor.length > 8192))
      throw new TypeError("membership cursor must be a non-empty bounded string");
    return this.#store.guestIdsForAccount(accountId, limit, options.cursor);
  }

  async canReadGuestHistory(principal: HistoryPrincipal, guestId: string): Promise<boolean> {
    required(guestId, "guestId");
    if (principal.kind === "guest") return principal.guestId === guestId;
    return (await this.#store.accountForGuest(guestId)) === principal.accountId;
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
