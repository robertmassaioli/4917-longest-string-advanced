import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import type { Account, AccountSession, AccountStore, GuestMembershipPage, OAuthLoginAttempt, OAuthLoginAttemptBinding, ProviderIdentity } from "../../../../shared/account.ts";
import { checkedNow, validateIdentity, validateTokenHash } from "../../../../shared/account.ts";

/** SQLite account adapter sharing the local campaign database and guest table. */
export class SqliteAccountStore implements AccountStore {
  readonly #db: Database.Database;
  readonly #clock: () => number;

  constructor(path: string, options: { clock?: () => number } = {}) {
    this.#clock = options.clock ?? Date.now;
    this.#db = new Database(path);
    this.#db.pragma("journal_mode = WAL");
    this.#db.pragma("foreign_keys = ON");
    this.#db.pragma("busy_timeout = 5000");
    this.#db.exec(`CREATE TABLE IF NOT EXISTS accounts (
      account_id TEXT PRIMARY KEY,
      created_at_ms INTEGER NOT NULL,
      robohash_id TEXT NOT NULL
    )`);
    this.#migrateCanonicalAccounts();
    this.#migrateAccountRoboHashIds();
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS account_identities (
        provider TEXT NOT NULL CHECK (provider IN ('google', 'github')),
        issuer TEXT NOT NULL,
        subject TEXT NOT NULL,
        account_id TEXT NOT NULL REFERENCES accounts(account_id),
        linked_at_ms INTEGER NOT NULL,
        PRIMARY KEY (provider, issuer, subject)
      );
      CREATE INDEX IF NOT EXISTS account_identities_by_account ON account_identities(account_id);
      CREATE TABLE IF NOT EXISTS better_auth_account_mappings (
        better_auth_user_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(account_id),
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS better_auth_account_mappings_by_account
        ON better_auth_account_mappings(account_id, better_auth_user_id);
      CREATE TABLE IF NOT EXISTS account_sessions (
        token_hash TEXT PRIMARY KEY CHECK (length(token_hash) = 64),
        account_id TEXT NOT NULL REFERENCES accounts(account_id),
        created_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        revoked_at_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS account_sessions_by_account ON account_sessions(account_id);
      CREATE TABLE IF NOT EXISTS guest_account_claims (
        guest_id TEXT PRIMARY KEY REFERENCES guests(guest_id),
        account_id TEXT NOT NULL UNIQUE REFERENCES accounts(account_id),
        claimed_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS guest_account_memberships (
        guest_id TEXT PRIMARY KEY REFERENCES guests(guest_id),
        account_id TEXT NOT NULL REFERENCES accounts(account_id),
        claimed_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS guest_account_memberships_by_account
        ON guest_account_memberships(account_id, guest_id);
      CREATE TABLE IF NOT EXISTS app_guest_account_memberships (
        guest_id TEXT PRIMARY KEY REFERENCES guests(guest_id),
        account_id TEXT NOT NULL REFERENCES accounts(account_id),
        claimed_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS app_guest_account_memberships_by_account
        ON app_guest_account_memberships(account_id, guest_id);
      CREATE TABLE IF NOT EXISTS oauth_login_attempts (
        state_hash TEXT PRIMARY KEY CHECK (length(state_hash) = 64),
        provider TEXT NOT NULL CHECK (provider IN ('google', 'github')),
        expected_origin TEXT NOT NULL,
        guest_id TEXT REFERENCES guests(guest_id),
        guest_session_token_hash TEXT CHECK (guest_session_token_hash IS NULL OR length(guest_session_token_hash) = 64),
        code_verifier TEXT NOT NULL,
        nonce TEXT,
        expires_at_ms INTEGER NOT NULL,
        consumed_at_ms INTEGER,
        CHECK ((guest_id IS NULL) = (guest_session_token_hash IS NULL))
      );
      CREATE INDEX IF NOT EXISTS oauth_login_attempts_by_expiry ON oauth_login_attempts(expires_at_ms);
      CREATE TABLE IF NOT EXISTS contribution_identity_links (
        identity_key TEXT PRIMARY KEY, identity_kind TEXT NOT NULL CHECK(identity_kind = 'guest'), account_id TEXT NOT NULL
      );
    `);
    this.#assertCanonicalForeignKeys();
    // Additively migrate the original one-to-one claim rows into many-to-one memberships.
    this.#db.exec(`INSERT OR IGNORE INTO guest_account_memberships (guest_id, account_id, claimed_at_ms)
      SELECT guest_id, account_id, claimed_at_ms FROM guest_account_claims`);
    this.#db.exec(`INSERT OR IGNORE INTO contribution_identity_links(identity_key,identity_kind,account_id)
      SELECT 'guest:' || guest_id, 'guest', account_id FROM guest_account_memberships`);
    this.#db.exec(`INSERT OR IGNORE INTO app_guest_account_memberships (guest_id, account_id, claimed_at_ms)
      SELECT guest_id, account_id, claimed_at_ms FROM guest_account_memberships`);
  }

  close(): void { this.#db.close(); }

  #migrateCanonicalAccounts(): void {
    const columns = this.#db.pragma("table_info(accounts)") as Array<{ name: string }>;
    const hasRoboHashId = columns.some(column => column.name === "robohash_id");
    const legacyProviderColumns = columns.some(column => column.name === "provider");
    const hasAppAccounts = this.#tableExists("app_accounts");
    const mappingUsesAppAccounts = this.#foreignKeyTarget("better_auth_account_mappings").includes("app_accounts");
    const guestMembershipUsesAppAccounts = this.#foreignKeyTarget("app_guest_account_memberships").includes("app_accounts");
    if (!legacyProviderColumns && !hasAppAccounts && !mappingUsesAppAccounts && !guestMembershipUsesAppAccounts) return;

    // Refuse to retire the old principal table if existing mappings point to
    // accounts that cannot be migrated. With FK enforcement disabled during
    // SQLite table replacement, validate these references explicitly first.
    if (hasAppAccounts) {
      const missingMappings = this.#tableExists("better_auth_account_mappings")
        ? this.#db.prepare(`SELECT m.better_auth_user_id FROM better_auth_account_mappings m
            LEFT JOIN app_accounts a ON a.account_id = m.account_id
            WHERE a.account_id IS NULL LIMIT 1`).get()
        : undefined;
      const missingMemberships = guestMembershipUsesAppAccounts
        ? this.#db.prepare(`SELECT m.guest_id FROM app_guest_account_memberships m
            LEFT JOIN app_accounts a ON a.account_id = m.account_id
            WHERE a.account_id IS NULL LIMIT 1`).get()
        : undefined;
      if (missingMappings || missingMemberships) {
        throw new Error("cannot migrate app_accounts: dependent Better Auth mappings or guest memberships reference missing account IDs");
      }
    }

    this.#db.pragma("foreign_keys = OFF");
    try {
      this.#db.transaction(() => {
        this.#db.exec(`CREATE TABLE accounts_canonical_migration (
          account_id TEXT PRIMARY KEY,
          created_at_ms INTEGER NOT NULL,
          robohash_id TEXT NOT NULL
        )`);
        const legacyAccounts = this.#db.prepare("SELECT account_id, created_at_ms" + (hasRoboHashId ? ", robohash_id" : "") + " FROM accounts").all() as Array<{account_id:string;created_at_ms:number;robohash_id?:string|null}>;
        const insertMigratedAccount = this.#db.prepare("INSERT INTO accounts_canonical_migration (account_id, created_at_ms, robohash_id) VALUES (?, ?, ?)");
        for (const row of legacyAccounts) insertMigratedAccount.run(row.account_id, row.created_at_ms, row.robohash_id || randomUUID());
        if (hasAppAccounts) {
          const appAccounts = this.#db.prepare("SELECT account_id, created_at_ms FROM app_accounts").all() as Array<{account_id:string;created_at_ms:number}>;
          const insertAppAccount = this.#db.prepare("INSERT OR IGNORE INTO accounts_canonical_migration (account_id, created_at_ms, robohash_id) VALUES (?, ?, ?)");
          for (const row of appAccounts) insertAppAccount.run(row.account_id, row.created_at_ms, randomUUID());
        }

        this.#db.exec(`CREATE TABLE IF NOT EXISTS account_identities (
          provider TEXT NOT NULL CHECK (provider IN ('google', 'github')),
          issuer TEXT NOT NULL,
          subject TEXT NOT NULL,
          account_id TEXT NOT NULL REFERENCES accounts(account_id),
          linked_at_ms INTEGER NOT NULL,
          PRIMARY KEY (provider, issuer, subject)
        )`);
        if (legacyProviderColumns) this.#db.exec(`INSERT INTO account_identities (provider, issuer, subject, account_id, linked_at_ms)
          SELECT provider, issuer, subject, account_id, created_at_ms FROM accounts`);

        if (this.#tableExists("better_auth_account_mappings")) {
          this.#db.exec(`CREATE TABLE better_auth_account_mappings_canonical (
            better_auth_user_id TEXT PRIMARY KEY,
            account_id TEXT NOT NULL REFERENCES accounts(account_id),
            created_at_ms INTEGER NOT NULL
          )`);
          this.#db.exec(`INSERT INTO better_auth_account_mappings_canonical
            SELECT better_auth_user_id, account_id, created_at_ms FROM better_auth_account_mappings`);
          this.#db.exec("DROP TABLE better_auth_account_mappings");
          this.#db.exec("ALTER TABLE better_auth_account_mappings_canonical RENAME TO better_auth_account_mappings");
        }

        if (this.#tableExists("app_guest_account_memberships") && guestMembershipUsesAppAccounts) {
          this.#db.exec(`CREATE TABLE app_guest_account_memberships_canonical (
            guest_id TEXT PRIMARY KEY REFERENCES guests(guest_id),
            account_id TEXT NOT NULL REFERENCES accounts(account_id),
            claimed_at_ms INTEGER NOT NULL
          )`);
          this.#db.exec(`INSERT INTO app_guest_account_memberships_canonical
            SELECT guest_id, account_id, claimed_at_ms FROM app_guest_account_memberships`);
          this.#db.exec("DROP TABLE app_guest_account_memberships");
          this.#db.exec("ALTER TABLE app_guest_account_memberships_canonical RENAME TO app_guest_account_memberships");
        }

        // Validate the replacement rows before dropping either old principal.
        const mappingCount = this.#tableExists("better_auth_account_mappings")
          ? (this.#db.prepare("SELECT COUNT(*) AS count FROM better_auth_account_mappings").get() as {count:number}).count : 0;
        const migratedMappingCount = this.#tableExists("better_auth_account_mappings")
          ? (this.#db.prepare(`SELECT COUNT(*) AS count FROM better_auth_account_mappings m
              JOIN accounts_canonical_migration a ON a.account_id=m.account_id`).get() as {count:number}).count : 0;
        if (mappingCount !== migratedMappingCount) throw new Error("cannot retire app_accounts: Better Auth mapping migration validation failed");
        const membershipCount = this.#tableExists("app_guest_account_memberships")
          ? (this.#db.prepare("SELECT COUNT(*) AS count FROM app_guest_account_memberships").get() as {count:number}).count : 0;
        const migratedMembershipCount = this.#tableExists("app_guest_account_memberships")
          ? (this.#db.prepare(`SELECT COUNT(*) AS count FROM app_guest_account_memberships m
              JOIN accounts_canonical_migration a ON a.account_id=m.account_id`).get() as {count:number}).count : 0;
        if (membershipCount !== migratedMembershipCount) throw new Error("cannot retire app_accounts: guest membership migration validation failed");

        this.#db.exec("DROP TABLE accounts");
        this.#db.exec("ALTER TABLE accounts_canonical_migration RENAME TO accounts");
        if (hasAppAccounts) this.#db.exec("DROP TABLE app_accounts");
        this.#db.exec("CREATE INDEX IF NOT EXISTS account_identities_by_account ON account_identities(account_id)");
      }).immediate();
    } finally {
      this.#db.pragma("foreign_keys = ON");
    }
  }

  #migrateAccountRoboHashIds(): void {
    const columns = this.#db.pragma("table_info(accounts)") as Array<{name:string}>;
    if (!columns.some(column => column.name === "robohash_id")) this.#db.exec("ALTER TABLE accounts ADD COLUMN robohash_id TEXT");
    this.#db.transaction(() => {
      const missing = this.#db.prepare("SELECT account_id FROM accounts WHERE robohash_id IS NULL OR robohash_id=''").all() as Array<{account_id:string}>;
      const update = this.#db.prepare("UPDATE accounts SET robohash_id=? WHERE account_id=?");
      for (const row of missing) update.run(randomUUID(), row.account_id);
      this.#db.exec("CREATE UNIQUE INDEX IF NOT EXISTS accounts_robohash_id_unique ON accounts(robohash_id)");
    }).immediate();
  }

  #assertCanonicalForeignKeys(): void {
    const violations = this.#db.pragma("foreign_key_check") as unknown[];
    if (violations.length > 0) throw new Error("account schema migration left foreign-key violations");
  }

  #tableExists(name: string): boolean {
    return !!this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  }

  #foreignKeyTarget(table: string): string[] {
    if (!this.#tableExists(table)) return [];
    return (this.#db.pragma(`foreign_key_list(${table})`) as Array<{ table: string }>).map(key => key.table);
  }

  async accountForProvider(identity: ProviderIdentity): Promise<Account | undefined> {
    validateIdentity(identity);
    const row = this.#db.prepare(`SELECT a.account_id, i.provider, i.issuer, i.subject, a.created_at_ms, a.robohash_id
      FROM account_identities i JOIN accounts a ON a.account_id = i.account_id
      WHERE i.provider = ? AND i.issuer = ? AND i.subject = ?`).get(identity.provider, identity.issuer, identity.subject) as AccountRow | undefined;
    return row ? account(row) : undefined;
  }

  async createAccount(identity: ProviderIdentity, accountId: string): Promise<Account> {
    validateIdentity(identity);
    text(accountId, "accountId");
    const now = checkedNow(this.#clock());
    const robohashId = randomUUID();
    try {
      this.#db.transaction(() => {
        this.#db.prepare("INSERT INTO accounts (account_id, created_at_ms, robohash_id) VALUES (?, ?, ?)").run(accountId, now, robohashId);
        this.#db.prepare(`INSERT INTO account_identities (provider, issuer, subject, account_id, linked_at_ms)
          VALUES (?, ?, ?, ?, ?)`).run(identity.provider, identity.issuer, identity.subject, accountId, now);
      }).immediate();
    } catch (error) {
      const existing = await this.accountForProvider(identity);
      if (existing) return existing;
      throw error;
    }
    return { accountId, robohashId, identity: structuredClone(identity), createdAt: new Date(now).toISOString() };
  }

  async ensureBetterAuthAccount(userId: string, accountId: string): Promise<string> {
    text(userId, "userId"); text(accountId, "accountId");
    const now = checkedNow(this.#clock());
    try {
      return this.#db.transaction(() => {
        const prior = this.#db.prepare("SELECT account_id FROM better_auth_account_mappings WHERE better_auth_user_id = ?")
          .get(userId) as { account_id: string } | undefined;
        if (prior) return prior.account_id;
        this.#db.prepare("INSERT INTO accounts (account_id, created_at_ms, robohash_id) VALUES (?, ?, ?)").run(accountId, now, randomUUID());
        this.#db.prepare("INSERT INTO better_auth_account_mappings (better_auth_user_id, account_id, created_at_ms) VALUES (?, ?, ?)")
          .run(userId, accountId, now);
        return accountId;
      }).immediate();
    } catch (error) {
      const prior = this.#db.prepare("SELECT account_id FROM better_auth_account_mappings WHERE better_auth_user_id = ?")
        .get(userId) as { account_id: string } | undefined;
      if (prior) return prior.account_id;
      throw error;
    }
  }

  async accountForBetterAuthUser(userId: string): Promise<string | undefined> {
    text(userId, "userId");
    const row = this.#db.prepare("SELECT account_id FROM better_auth_account_mappings WHERE better_auth_user_id = ?")
      .get(userId) as { account_id: string } | undefined;
    return row?.account_id;
  }

  async robohashIdForAccount(accountId: string): Promise<string | undefined> {
    text(accountId, "accountId");
    const row = this.#db.prepare("SELECT robohash_id FROM accounts WHERE account_id=?")
      .get(accountId) as {robohash_id:string}|undefined;
    return row?.robohash_id;
  }

  async createAccountSession(tokenHash: string, accountId: string, expiresAtMs: number): Promise<AccountSession> {
    validateTokenHash(tokenHash); text(accountId, "accountId"); checkedNow(expiresAtMs);
    const now = checkedNow(this.#clock());
    if (expiresAtMs <= now) throw new RangeError("session expiry must be in the future");
    const run = this.#db.transaction(() => {
      const prior = this.#db.prepare("SELECT account_id, created_at_ms, expires_at_ms, revoked_at_ms FROM account_sessions WHERE token_hash = ?")
        .get(tokenHash) as SessionRow | undefined;
      if (prior) {
        if (prior.account_id !== accountId || prior.expires_at_ms !== expiresAtMs) throw new RangeError("session token hash already exists with conflicting identity");
        return session(prior);
      }
      this.#db.prepare(`INSERT INTO account_sessions (token_hash, account_id, created_at_ms, expires_at_ms, revoked_at_ms)
        VALUES (?, ?, ?, ?, NULL)`).run(tokenHash, accountId, now, expiresAtMs);
      return { accountId, createdAt: iso(now), expiresAt: iso(expiresAtMs), revokedAt: null };
    });
    return run.immediate();
  }

  async accountForSessionHash(tokenHash: string, nowMs: number): Promise<string | undefined> {
    if (!/^[a-f0-9]{64}$/.test(tokenHash)) return undefined;
    checkedNow(nowMs);
    const row = this.#db.prepare(`SELECT account_id FROM account_sessions WHERE token_hash = ? AND revoked_at_ms IS NULL
      AND expires_at_ms > ?`).get(tokenHash, nowMs) as { account_id: string } | undefined;
    return row?.account_id;
  }

  async revokeAccountSession(tokenHash: string, nowMs: number): Promise<boolean> {
    validateTokenHash(tokenHash); checkedNow(nowMs);
    this.#db.prepare("UPDATE account_sessions SET revoked_at_ms = COALESCE(revoked_at_ms, ?) WHERE token_hash = ?")
      .run(nowMs, tokenHash);
    return !!this.#db.prepare("SELECT 1 AS found FROM account_sessions WHERE token_hash = ?").get(tokenHash);
  }

  async claimGuest(guestId: string, accountId: string): Promise<"claimed" | "already-linked"> {
    text(guestId, "guestId"); text(accountId, "accountId");
    const now = checkedNow(this.#clock());
    return this.#db.transaction(() => {
      const guest = this.#db.prepare("SELECT guest_id FROM guests WHERE guest_id = ?").get(guestId);
      if (!guest) throw new RangeError("guest does not exist");
      const prior = this.#db.prepare("SELECT account_id FROM app_guest_account_memberships WHERE guest_id = ?")
        .get(guestId) as { account_id: string } | undefined;
      if (prior) {
        if (prior.account_id === accountId) {
          const projection = this.#db.prepare("SELECT account_id FROM contribution_identity_links WHERE identity_key=?").get(`guest:${guestId}`) as {account_id:string}|undefined;
          if (projection && projection.account_id !== accountId) throw new RangeError("guest contribution identity points at a different account");
          this.#db.prepare("INSERT OR IGNORE INTO contribution_identity_links(identity_key,identity_kind,account_id) VALUES (?, 'guest', ?)")
            .run(`guest:${guestId}`, accountId);
          this.#invalidateContributionProjection();
          return "already-linked";
        }
        throw new RangeError("guest is already linked to another account");
      }
      this.#db.prepare("INSERT INTO app_guest_account_memberships (guest_id, account_id, claimed_at_ms) VALUES (?, ?, ?)")
        .run(guestId, accountId, now);
      this.#db.prepare("INSERT INTO contribution_identity_links(identity_key,identity_kind,account_id) VALUES (?, 'guest', ?)")
        .run(`guest:${guestId}`, accountId);
      this.#invalidateContributionProjection();
      return "claimed";
    }).immediate();
  }

  async guestIdsForAccount(accountId: string, limit: number, cursor?: string): Promise<GuestMembershipPage> {
    text(accountId, "accountId"); validatePageLimit(limit);
    const afterGuestId = cursor === undefined ? undefined : decodeMembershipCursor(cursor, accountId);
    const rows = (afterGuestId === undefined
      ? this.#db.prepare(`SELECT guest_id FROM app_guest_account_memberships WHERE account_id = ? ORDER BY guest_id LIMIT ?`).all(accountId, limit + 1)
      : this.#db.prepare(`SELECT guest_id FROM app_guest_account_memberships WHERE account_id = ? AND guest_id > ? ORDER BY guest_id LIMIT ?`).all(accountId, afterGuestId, limit + 1)) as Array<{ guest_id: string }>;
    const hasMore = rows.length > limit;
    const guestIds = rows.slice(0, limit).map(row => row.guest_id);
    return { guestIds, nextCursor: hasMore ? encodeMembershipCursor(accountId, guestIds.at(-1)!) : null };
  }

  async accountForGuest(guestId: string): Promise<string | undefined> {
    const row = this.#db.prepare("SELECT account_id FROM app_guest_account_memberships WHERE guest_id = ?").get(guestId) as { account_id: string } | undefined;
    return row?.account_id;
  }

  async guestExists(guestId: string): Promise<boolean> {
    return !!this.#db.prepare("SELECT 1 AS found FROM guests WHERE guest_id = ?").get(guestId);
  }

  async createOAuthLoginAttempt(attempt: OAuthLoginAttempt): Promise<void> {
    validateOAuthAttempt(attempt);
    this.#db.prepare(`DELETE FROM oauth_login_attempts WHERE state_hash IN
      (SELECT state_hash FROM oauth_login_attempts WHERE expires_at_ms <= ? OR consumed_at_ms IS NOT NULL LIMIT 50)`)
      .run(checkedNow(this.#clock()));
    this.#db.prepare(`INSERT INTO oauth_login_attempts
      (state_hash, provider, expected_origin, guest_id, guest_session_token_hash, code_verifier, nonce, expires_at_ms, consumed_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`).run(attempt.stateHash, attempt.provider, attempt.expectedOrigin,
      attempt.guestId, attempt.guestSessionTokenHash, attempt.codeVerifier, attempt.nonce, attempt.expiresAtMs);
  }

  async consumeOAuthLoginAttempt(binding: OAuthLoginAttemptBinding): Promise<OAuthLoginAttempt | undefined> {
    validateOAuthBinding(binding);
    const consume = this.#db.transaction(() => {
      const row = this.#db.prepare(`SELECT state_hash, provider, expected_origin, guest_id, guest_session_token_hash,
        code_verifier, nonce, expires_at_ms, consumed_at_ms FROM oauth_login_attempts WHERE state_hash = ?`).get(binding.stateHash) as OAuthAttemptRow | undefined;
      if (!row || row.provider !== binding.provider || row.consumed_at_ms !== null || row.expires_at_ms <= binding.nowMs || row.expected_origin !== binding.expectedOrigin ||
          row.guest_id !== binding.guestId || row.guest_session_token_hash !== binding.guestSessionTokenHash) return undefined;
      this.#db.prepare("UPDATE oauth_login_attempts SET consumed_at_ms = ? WHERE state_hash = ? AND consumed_at_ms IS NULL")
        .run(binding.nowMs, binding.stateHash);
      return oauthAttempt({ ...row, consumed_at_ms: binding.nowMs });
    });
    return consume.immediate();
  }

  #invalidateContributionProjection(): void {
    const exists = this.#db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name='contribution_snapshot_meta'").get();
    if (!exists) return;
    this.#db.prepare("UPDATE contribution_snapshot_meta SET revision=revision+1 WHERE meta_key='public'").run();
    this.#db.prepare("DELETE FROM contribution_snapshots WHERE snapshot_key='public'").run();
    this.#db.prepare("DELETE FROM contribution_snapshot_build WHERE build_key='public'").run();
    this.#db.prepare("DELETE FROM contribution_snapshot_build_totals").run();
    this.#db.prepare("DELETE FROM contribution_snapshot_build_accounts").run();
  }
}

function encodeMembershipCursor(accountId: string, afterGuestId: string): string {
  return Buffer.from(JSON.stringify({ version: 1, accountId, afterGuestId }), "utf8").toString("base64url");
}
function decodeMembershipCursor(cursor: string, accountId: string): string {
  let value: any;
  try { value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")); } catch { throw new TypeError("invalid membership cursor"); }
  if (!value || value.version !== 1 || value.accountId !== accountId || typeof value.afterGuestId !== "string" || !value.afterGuestId)
    throw new TypeError("membership cursor does not match account");
  return value.afterGuestId;
}
function validatePageLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError("membership page limit must be between 1 and 100");
}
function validateOAuthAttempt(attempt: OAuthLoginAttempt): void {
  validateOAuthBinding({ stateHash: attempt.stateHash, provider: attempt.provider, expectedOrigin: attempt.expectedOrigin, guestId: attempt.guestId,
    guestSessionTokenHash: attempt.guestSessionTokenHash, nowMs: 0 });
  if (!(attempt.provider === "google" || attempt.provider === "github") || typeof attempt.codeVerifier !== "string" ||
      attempt.codeVerifier.length < 43 || attempt.codeVerifier.length > 128 ||
      (attempt.provider === "google" ? typeof attempt.nonce !== "string" || attempt.nonce.length < 16 : attempt.nonce !== null) ||
      !Number.isSafeInteger(attempt.expiresAtMs) || attempt.expiresAtMs <= 0 || attempt.consumedAtMs !== null)
    throw new TypeError("OAuth login attempt is invalid");
}
function validateOAuthBinding(binding: OAuthLoginAttemptBinding): void {
  if (!/^[a-f0-9]{64}$/.test(binding.stateHash)) throw new TypeError("stateHash must be lowercase SHA-256 hex");
  if (!(binding.provider === "google" || binding.provider === "github")) throw new TypeError("OAuth provider is invalid");
  if (typeof binding.expectedOrigin !== "string") throw new TypeError("expectedOrigin must be a string");
  let origin: URL;
  try { origin = new URL(binding.expectedOrigin); } catch { throw new TypeError("expectedOrigin must be an origin"); }
  if (origin.origin !== binding.expectedOrigin || !["https:", "http:"].includes(origin.protocol)) throw new TypeError("expectedOrigin must be a canonical HTTP origin");
  if ((binding.guestId === null) !== (binding.guestSessionTokenHash === null)) throw new TypeError("guest session binding is incomplete");
  if (binding.guestId !== null) text(binding.guestId, "guestId");
  if (binding.guestSessionTokenHash !== null && !/^[a-f0-9]{64}$/.test(binding.guestSessionTokenHash))
    throw new TypeError("guestSessionTokenHash must be lowercase SHA-256 hex");
  checkedNow(binding.nowMs);
}
function oauthAttempt(row: OAuthAttemptRow): OAuthLoginAttempt {
  return { stateHash: row.state_hash, provider: row.provider, expectedOrigin: row.expected_origin, guestId: row.guest_id,
    guestSessionTokenHash: row.guest_session_token_hash, codeVerifier: row.code_verifier, nonce: row.nonce,
    expiresAtMs: row.expires_at_ms, consumedAtMs: row.consumed_at_ms };
}

interface AccountRow { account_id: string; provider: string; issuer: string; subject: string; created_at_ms: number; robohash_id: string; }
interface SessionRow { account_id: string; created_at_ms: number; expires_at_ms: number; revoked_at_ms: number | null; }
interface OAuthAttemptRow { state_hash: string; provider: "google" | "github"; expected_origin: string; guest_id: string | null;
  guest_session_token_hash: string | null; code_verifier: string; nonce: string | null; expires_at_ms: number; consumed_at_ms: number | null; }
function account(row: AccountRow): Account {
  return { accountId: row.account_id, robohashId: row.robohash_id, identity: { provider: row.provider as ProviderIdentity["provider"], issuer: row.issuer, subject: row.subject }, createdAt: iso(row.created_at_ms) };
}
function session(row: SessionRow): AccountSession {
  return { accountId: row.account_id, createdAt: iso(row.created_at_ms), expiresAt: iso(row.expires_at_ms),
    revokedAt: row.revoked_at_ms === null ? null : iso(row.revoked_at_ms) };
}
function iso(value: number): string { return new Date(checkedNow(value)).toISOString(); }
function text(value: string, name: string): void {
  if (typeof value !== "string" || !value || value.length > 2048) throw new TypeError(`${name} must be a non-empty bounded string`);
}
