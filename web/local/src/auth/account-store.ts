import Database from "better-sqlite3";
import { mergePersonalBests } from "../stores/personal-bests.ts";
import { RECENT_RANGES_PER_ACCOUNT, syncRangeStatus } from "../server/range-status.ts";
import { randomUUID } from "node:crypto";
import type { Account, AccountAuthorization, AccountAuthorizationListItem, AccountAuthorizationStore, AccountRole, AdminAuditEvent, AdminCapability, AuthorizationChange, CandidateAccess, AccountSession, OAuthLoginAttempt, OAuthLoginAttemptBinding, ProviderIdentity, TrustStatus } from "../../../../shared/account.ts";
import { checkedNow, validateIdentity, validateTokenHash } from "../../../../shared/account.ts";

/** SQLite account adapter sharing the local campaign database. */
export class SqliteAccountStore implements AccountAuthorizationStore {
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
    this.#removeLegacyGuestState();
    this.#migrateCanonicalAccounts();
    this.#migrateAccountRoboHashIds();
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS account_authorization (
        account_id TEXT PRIMARY KEY REFERENCES accounts(account_id),
        role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'administrator')),
        trust_status TEXT NOT NULL DEFAULT 'untrusted' CHECK (trust_status IN ('untrusted', 'trusted')),
        candidate_access TEXT NOT NULL DEFAULT 'allowed' CHECK (candidate_access IN ('allowed', 'blocked')),
        authorization_version INTEGER NOT NULL DEFAULT 1 CHECK (authorization_version > 0),
        trust_changed_at_ms INTEGER,
        trust_changed_by_account_id TEXT,
        trust_reason TEXT
      );
      CREATE TABLE IF NOT EXISTS account_admin_capabilities (
        account_id TEXT NOT NULL REFERENCES accounts(account_id), capability TEXT NOT NULL,
        granted_at_ms INTEGER NOT NULL, granted_by_account_id TEXT NOT NULL,
        PRIMARY KEY (account_id, capability)
      );
      CREATE TABLE IF NOT EXISTS admin_audit_events (
        event_id TEXT PRIMARY KEY, actor_account_id TEXT NOT NULL, target_account_id TEXT NOT NULL,
        action TEXT NOT NULL, old_value_json TEXT NOT NULL, new_value_json TEXT NOT NULL,
        reason TEXT NOT NULL, request_id TEXT NOT NULL, created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS admin_audit_events_by_target ON admin_audit_events(target_account_id, created_at_ms DESC);
      CREATE TRIGGER IF NOT EXISTS admin_audit_events_no_update BEFORE UPDATE ON admin_audit_events
        BEGIN SELECT RAISE(ABORT, 'administrator audit events are append-only'); END;
      CREATE TRIGGER IF NOT EXISTS admin_audit_events_no_delete BEFORE DELETE ON admin_audit_events
        BEGIN SELECT RAISE(ABORT, 'administrator audit events are append-only'); END;
      CREATE TABLE IF NOT EXISTS account_identities (
        provider TEXT NOT NULL CHECK (provider IN ('google', 'github')),
        issuer TEXT NOT NULL,
        subject TEXT NOT NULL,
        account_id TEXT NOT NULL REFERENCES accounts(account_id),
        linked_at_ms INTEGER NOT NULL,
        PRIMARY KEY (provider, issuer, subject)
      );
      CREATE INDEX IF NOT EXISTS account_identities_by_account ON account_identities(account_id);
      CREATE TABLE IF NOT EXISTS account_merge_audit (
        merge_id TEXT PRIMARY KEY, surviving_account_id TEXT NOT NULL, merged_account_id TEXT NOT NULL,
        proof_provider TEXT NOT NULL, proof_issuer TEXT NOT NULL, proof_subject TEXT NOT NULL,
        merged_at_ms INTEGER NOT NULL
      );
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
      CREATE TABLE IF NOT EXISTS oauth_login_attempts (
        state_hash TEXT PRIMARY KEY CHECK (length(state_hash) = 64),
        provider TEXT NOT NULL CHECK (provider IN ('google', 'github')),
        expected_origin TEXT NOT NULL,
        code_verifier TEXT NOT NULL,
        nonce TEXT,
        target_account_id TEXT,
        expires_at_ms INTEGER NOT NULL,
        consumed_at_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS oauth_login_attempts_by_expiry ON oauth_login_attempts(expires_at_ms);
      CREATE TABLE IF NOT EXISTS account_merge_challenges (
        token_hash TEXT PRIMARY KEY CHECK(length(token_hash)=64), surviving_account_id TEXT NOT NULL,
        merged_account_id TEXT NOT NULL, proof_provider TEXT NOT NULL, proof_issuer TEXT NOT NULL, proof_subject TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL, consumed_at_ms INTEGER
      );
      CREATE TABLE IF NOT EXISTS account_merge_validation_evidence (
        merge_id TEXT NOT NULL, job_id TEXT NOT NULL, generation INTEGER NOT NULL,
        original_account_id TEXT NOT NULL, surviving_account_id TEXT NOT NULL,
        PRIMARY KEY(merge_id, job_id, generation)
      );
    `);
    this.#db.exec(`INSERT OR IGNORE INTO account_authorization(account_id) SELECT account_id FROM accounts`);
    if (!(this.#db.pragma("table_info(oauth_login_attempts)") as Array<{name:string}>).some(column => column.name === "target_account_id"))
      this.#db.exec("ALTER TABLE oauth_login_attempts ADD COLUMN target_account_id TEXT");
    this.#assertCanonicalForeignKeys();
  }

  #removeLegacyGuestState(): void {
    for (const table of ["guest_account_claims", "guest_account_memberships", "app_guest_account_memberships", "contribution_identity_links"])
      this.#db.exec(`DROP TABLE IF EXISTS "${table}"`);
    if (!this.#tableExists("oauth_login_attempts")) return;
    const columns = new Set((this.#db.pragma("table_info(oauth_login_attempts)") as Array<{name:string}>).map(column => column.name));
    if (!columns.has("guest_id") && !columns.has("guest_session_token_hash")) return;
    this.#db.pragma("foreign_keys = OFF");
    try {
      this.#db.transaction(() => {
        this.#db.exec(`CREATE TABLE oauth_login_attempts_without_guest (
          state_hash TEXT PRIMARY KEY CHECK(length(state_hash)=64), provider TEXT NOT NULL CHECK(provider IN ('google','github')),
          expected_origin TEXT NOT NULL, code_verifier TEXT NOT NULL, nonce TEXT, expires_at_ms INTEGER NOT NULL, consumed_at_ms INTEGER
        )`);
        this.#db.exec(`INSERT INTO oauth_login_attempts_without_guest
          SELECT state_hash,provider,expected_origin,code_verifier,nonce,expires_at_ms,consumed_at_ms FROM oauth_login_attempts`);
        this.#db.exec("DROP TABLE oauth_login_attempts; ALTER TABLE oauth_login_attempts_without_guest RENAME TO oauth_login_attempts;");
        this.#db.exec("CREATE INDEX IF NOT EXISTS oauth_login_attempts_by_expiry ON oauth_login_attempts(expires_at_ms)");
      }).immediate();
    } finally { this.#db.pragma("foreign_keys = ON"); }
  }

  close(): void { this.#db.close(); }

  async authorizationForAccount(accountId: string): Promise<AccountAuthorization> {
    text(accountId, "accountId");
    const row = this.#db.prepare(`SELECT account_id, role, trust_status, candidate_access, authorization_version,
      trust_changed_at_ms, trust_changed_by_account_id, trust_reason FROM account_authorization WHERE account_id = ?`)
      .get(accountId) as AuthorizationRow | undefined;
    if (!row) throw new RangeError("application account does not exist");
    const capabilities = (this.#db.prepare(`SELECT capability FROM account_admin_capabilities WHERE account_id = ? ORDER BY capability`)
      .all(accountId) as Array<{ capability: string }>).map(item => capability(item.capability));
    return authorization(row, capabilities);
  }

  async setAccountRole(input: AuthorizationChange & { role: AccountRole }): Promise<AccountAuthorization> {
    if (input.role !== "user" && input.role !== "administrator") throw new TypeError("role is invalid");
    return this.#changeAuthorization(input, "role.changed", input.role, () => {
      this.#db.prepare("UPDATE account_authorization SET role = ? WHERE account_id = ?").run(input.role, input.targetAccountId);
    });
  }

  async setTrustStatus(input: AuthorizationChange & { trustStatus: TrustStatus }): Promise<AccountAuthorization> {
    if (input.trustStatus !== "trusted" && input.trustStatus !== "untrusted") throw new TypeError("trustStatus is invalid");
    return this.#changeAuthorization(input, "trust.changed", input.trustStatus, now => {
      this.#db.prepare(`UPDATE account_authorization SET trust_status = ?, trust_changed_at_ms = ?,
        trust_changed_by_account_id = ?, trust_reason = ? WHERE account_id = ?`)
        .run(input.trustStatus, now, input.actorAccountId, input.reason, input.targetAccountId);
    });
  }

  async setCandidateAccess(input: AuthorizationChange & { candidateAccess: CandidateAccess }): Promise<AccountAuthorization> {
    if (input.candidateAccess !== "allowed" && input.candidateAccess !== "blocked") throw new TypeError("candidateAccess is invalid");
    return this.#changeAuthorization(input, "candidate_access.changed", input.candidateAccess, () => {
      this.#db.prepare("UPDATE account_authorization SET candidate_access = ? WHERE account_id = ?")
        .run(input.candidateAccess, input.targetAccountId);
    });
  }

  async setAdminCapabilities(input: AuthorizationChange & { capabilities: AdminCapability[] }): Promise<AccountAuthorization> {
    const desired = [...new Set(input.capabilities)].sort();
    desired.forEach(capability);
    return this.#changeAuthorization(input, "capabilities.changed", desired, now => {
      this.#db.prepare("DELETE FROM account_admin_capabilities WHERE account_id = ?").run(input.targetAccountId);
      const insert = this.#db.prepare(`INSERT INTO account_admin_capabilities(account_id, capability, granted_at_ms, granted_by_account_id)
        VALUES (?, ?, ?, ?)`);
      for (const item of desired) insert.run(input.targetAccountId, item, now, input.actorAccountId);
    });
  }

  /** Idempotent local fixture/bootstrap provisioning. Defaults are never applied over existing state. */
  async ensureAuthorization(accountId: string, values: { role?: AccountRole; capabilities?: AdminCapability[]; actorAccountId?: string }): Promise<AccountAuthorization> {
    text(accountId, "accountId");
    const role = values.role ?? "user";
    if (role !== "user" && role !== "administrator") throw new TypeError("role is invalid");
    const caps = [...new Set(values.capabilities ?? [])].sort(); caps.forEach(capability);
    const actor = values.actorAccountId ?? accountId;
    text(actor, "actorAccountId");
    const now = checkedNow(this.#clock());
    this.#db.transaction(() => {
      const exists = this.#db.prepare("SELECT 1 AS found FROM account_authorization WHERE account_id = ?").get(accountId);
      if (!exists) throw new RangeError("application account does not exist");
      const before = this.#readAuthorization(accountId);
      const beforeCaps = this.#readCapabilities(accountId);
      const changed = before.role !== role || JSON.stringify(beforeCaps) !== JSON.stringify(caps);
      if (changed) {
        this.#db.prepare(`UPDATE account_authorization SET role = ? WHERE account_id = ?`).run(role, accountId);
        this.#db.prepare("DELETE FROM account_admin_capabilities WHERE account_id = ?").run(accountId);
        const insert = this.#db.prepare(`INSERT INTO account_admin_capabilities(account_id, capability, granted_at_ms, granted_by_account_id)
          VALUES (?, ?, ?, ?)`);
        for (const item of caps) insert.run(accountId, item, now, actor);
        this.#db.prepare("UPDATE account_authorization SET authorization_version = authorization_version + 1 WHERE account_id = ?").run(accountId);
        this.#insertAudit({ eventId: `bootstrap:${accountId}`, actorAccountId: actor, targetAccountId: accountId,
          action: "authorization.bootstrapped", oldValue: { role: before.role, capabilities: beforeCaps }, newValue: { role, capabilities: caps },
          reason: "Local development fixture provisioning", requestId: `bootstrap:${accountId}`, createdAtMs: now });
      }
    }).immediate();
    return this.authorizationForAccount(accountId);
  }

  async auditHistory(options: { targetAccountId?: string; limit?: number; before?: string } = {}): Promise<AdminAuditEvent[]> {
    const limit = options.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new RangeError("audit page limit must be between 1 and 200");
    const before = options.before === undefined ? undefined : Date.parse(options.before);
    if (before !== undefined && !Number.isFinite(before)) throw new TypeError("audit cursor must be a valid timestamp");
    const rows = (options.targetAccountId === undefined
      ? before === undefined
        ? this.#db.prepare(`SELECT * FROM admin_audit_events ORDER BY created_at_ms DESC, event_id DESC LIMIT ?`).all(limit)
        : this.#db.prepare(`SELECT * FROM admin_audit_events WHERE created_at_ms < ? ORDER BY created_at_ms DESC, event_id DESC LIMIT ?`).all(before, limit)
      : before === undefined
        ? this.#db.prepare(`SELECT * FROM admin_audit_events WHERE target_account_id = ? ORDER BY created_at_ms DESC, event_id DESC LIMIT ?`).all(options.targetAccountId, limit)
        : this.#db.prepare(`SELECT * FROM admin_audit_events WHERE target_account_id = ? AND created_at_ms < ? ORDER BY created_at_ms DESC, event_id DESC LIMIT ?`).all(options.targetAccountId, before, limit)) as AuditRow[];
    return rows.map(row => ({ eventId: row.event_id, actorAccountId: row.actor_account_id, targetAccountId: row.target_account_id,
      action: auditAction(row.action), oldValue: JSON.parse(row.old_value_json), newValue: JSON.parse(row.new_value_json),
      reason: row.reason, requestId: row.request_id, createdAt: iso(row.created_at_ms) }));
  }

  async listAuthorizations(options: { query?: string; limit?: number; cursor?: string } = {}): Promise<{ accounts: AccountAuthorizationListItem[]; nextCursor: string | null }> {
    const limit = options.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError("account page limit must be between 1 and 100");
    if (options.query !== undefined && (typeof options.query !== "string" || options.query.length > 200)) throw new TypeError("account query must be a bounded string");
    if (options.cursor !== undefined) text(options.cursor, "cursor");
    const query = options.query?.trim().toLowerCase();
    const hasVerifiedEmailSource = this.#hasVerifiedBetterAuthEmailSource();
    const emailSelection = hasVerifiedEmailSource ? `u.email AS email` : `NULL AS email`;
    const emailJoin = hasVerifiedEmailSource ? `LEFT JOIN better_auth_account_mappings m ON m.account_id = a.account_id
      LEFT JOIN "user" u ON u.id = m.better_auth_user_id AND u."emailVerified" = 1` : ``;
    const base = `SELECT a.account_id, a.role, a.trust_status, a.candidate_access, a.authorization_version,
      a.trust_changed_at_ms, a.trust_changed_by_account_id, a.trust_reason, ${emailSelection}
      FROM account_authorization a ${emailJoin}`;
    // Treat LIKE metacharacters as literal input so a bounded search cannot turn into an unbounded wildcard scan.
    const likeQuery = query?.replace(/[\\%_]/g, "\\$&");
    const emailSearch = hasVerifiedEmailSource ? "u.email" : "NULL";
    const predicates = [query ? `(lower(a.account_id) LIKE ? ESCAPE '\\' OR lower(coalesce(${emailSearch}, '')) LIKE ? ESCAPE '\\')` : ""]
      .filter(Boolean);
    if (options.cursor !== undefined) predicates.push("a.account_id > ?");
    const where = predicates.length ? ` WHERE ${predicates.join(" AND ")}` : "";
    const args: Array<string | number> = [];
    if (query) args.push(`%${likeQuery}%`, `%${likeQuery}%`);
    if (options.cursor !== undefined) args.push(options.cursor);
    args.push(limit + 1);
    const rows = this.#db.prepare(`${base}${where} ORDER BY a.account_id LIMIT ?`).all(...args) as AuthorizationRow[];
    const more = rows.length > limit;
    const page = rows.slice(0, limit);
    const accounts: AccountAuthorizationListItem[] = page.map(row => ({ ...authorization(row, this.#readCapabilities(row.account_id)),
      ...(typeof row.email === "string" ? { email: row.email } : {}) }));
    return { accounts, nextCursor: more ? page.at(-1)!.account_id : null };
  }

  #hasVerifiedBetterAuthEmailSource(): boolean {
    const tables = this.#db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('user', 'better_auth_account_mappings')`).all() as Array<{ name: string }>;
    if (!tables.some(table => table.name === "user") || !tables.some(table => table.name === "better_auth_account_mappings")) return false;
    const columns = this.#db.prepare(`PRAGMA table_info("user")`).all() as Array<{ name: string }>;
    const names = new Set(columns.map(column => column.name));
    return names.has("id") && names.has("email") && names.has("emailVerified");
  }

  #changeAuthorization(input: AuthorizationChange, action: AdminAuditEvent["action"], next: unknown, mutate: (now: number) => void): Promise<AccountAuthorization> {
    text(input.actorAccountId, "actorAccountId"); text(input.targetAccountId, "targetAccountId");
    text(input.requestId, "requestId"); text(input.reason, "reason");
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) throw new RangeError("expectedVersion must be a positive integer");
    const now = checkedNow(this.#clock());
    this.#db.transaction(() => {
      const prior = this.#db.prepare("SELECT actor_account_id, target_account_id FROM admin_audit_events WHERE event_id = ?").get(input.requestId) as
        { actor_account_id: string; target_account_id: string } | undefined;
      if (prior) {
        if (prior.actor_account_id !== input.actorAccountId || prior.target_account_id !== input.targetAccountId) throw new RangeError("requestId was already used for another change");
        return;
      }
      const old = this.#readAuthorization(input.targetAccountId);
      if (old.authorizationVersion !== input.expectedVersion) throw new RangeError("authorization version conflict");
      const oldValue = action === "capabilities.changed" ? old.capabilities : valueFor(old, action);
      mutate(now);
      this.#db.prepare("UPDATE account_authorization SET authorization_version = authorization_version + 1 WHERE account_id = ?")
        .run(input.targetAccountId);
      this.#insertAudit({ eventId: input.requestId, actorAccountId: input.actorAccountId, targetAccountId: input.targetAccountId,
        action, oldValue, newValue: next, reason: input.reason, requestId: input.requestId, createdAtMs: now });
    }).immediate();
    return this.authorizationForAccount(input.targetAccountId);
  }

  #readAuthorization(accountId: string): AccountAuthorization {
    const row = this.#db.prepare(`SELECT account_id, role, trust_status, candidate_access, authorization_version,
      trust_changed_at_ms, trust_changed_by_account_id, trust_reason FROM account_authorization WHERE account_id = ?`)
      .get(accountId) as AuthorizationRow | undefined;
    if (!row) throw new RangeError("application account does not exist");
    return authorization(row, this.#readCapabilities(accountId));
  }
  #readCapabilities(accountId: string): AdminCapability[] {
    return (this.#db.prepare(`SELECT capability FROM account_admin_capabilities WHERE account_id = ? ORDER BY capability`).all(accountId) as Array<{ capability: string }>).map(row => capability(row.capability));
  }
  #insertAudit(event: { eventId: string; actorAccountId: string; targetAccountId: string; action: AdminAuditEvent["action"]; oldValue: unknown; newValue: unknown; reason: string; requestId: string; createdAtMs: number }): void {
    this.#db.prepare(`INSERT OR IGNORE INTO admin_audit_events(event_id, actor_account_id, target_account_id, action, old_value_json, new_value_json, reason, request_id, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(event.eventId, event.actorAccountId, event.targetAccountId, event.action,
      JSON.stringify(event.oldValue), JSON.stringify(event.newValue), event.reason, event.requestId, event.createdAtMs);
  }


  #migrateCanonicalAccounts(): void {
    const columns = this.#db.pragma("table_info(accounts)") as Array<{ name: string }>;
    const hasRoboHashId = columns.some(column => column.name === "robohash_id");
    const legacyProviderColumns = columns.some(column => column.name === "provider");
    const hasAppAccounts = this.#tableExists("app_accounts");
    const mappingUsesAppAccounts = this.#foreignKeyTarget("better_auth_account_mappings").includes("app_accounts");
    if (!legacyProviderColumns && !hasAppAccounts && !mappingUsesAppAccounts) return;

    // Refuse to retire the old principal table if existing mappings point to
    // accounts that cannot be migrated. With FK enforcement disabled during
    // SQLite table replacement, validate these references explicitly first.
    if (hasAppAccounts) {
      const missingMappings = this.#tableExists("better_auth_account_mappings")
        ? this.#db.prepare(`SELECT m.better_auth_user_id FROM better_auth_account_mappings m
            LEFT JOIN app_accounts a ON a.account_id = m.account_id
            WHERE a.account_id IS NULL LIMIT 1`).get()
        : undefined;
      if (missingMappings) throw new Error("cannot migrate app_accounts: dependent Better Auth mappings reference missing account IDs");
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


        // Validate the replacement rows before dropping either old principal.
        const mappingCount = this.#tableExists("better_auth_account_mappings")
          ? (this.#db.prepare("SELECT COUNT(*) AS count FROM better_auth_account_mappings").get() as {count:number}).count : 0;
        const migratedMappingCount = this.#tableExists("better_auth_account_mappings")
          ? (this.#db.prepare(`SELECT COUNT(*) AS count FROM better_auth_account_mappings m
              JOIN accounts_canonical_migration a ON a.account_id=m.account_id`).get() as {count:number}).count : 0;
        if (mappingCount !== migratedMappingCount) throw new Error("cannot retire app_accounts: Better Auth mapping migration validation failed");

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

  async linkProvider(identity: ProviderIdentity, accountId: string): Promise<void> {
    validateIdentity(identity); text(accountId, "accountId");
    const now = checkedNow(this.#clock());
    this.#db.transaction(() => {
      if (!this.#db.prepare("SELECT 1 FROM accounts WHERE account_id=?").get(accountId)) throw new RangeError("account does not exist");
      const prior = this.#db.prepare("SELECT account_id FROM account_identities WHERE provider=? AND issuer=? AND subject=?")
        .get(identity.provider, identity.issuer, identity.subject) as {account_id:string}|undefined;
      if (prior && prior.account_id !== accountId) throw new RangeError("provider identity is linked to another account; explicit account merge is required");
      this.#db.prepare(`INSERT OR IGNORE INTO account_identities(provider,issuer,subject,account_id,linked_at_ms) VALUES(?,?,?,?,?)`)
        .run(identity.provider, identity.issuer, identity.subject, accountId, now);
    }).immediate();
  }

  async mergeAccounts(survivor: string, loser: string, proof: ProviderIdentity): Promise<void> {
    validateIdentity(proof); text(survivor, "survivingAccountId"); text(loser, "mergedAccountId");
    if (survivor === loser) throw new RangeError("accounts must be different to merge");
    this.#db.transaction(() => {
      const accounts = this.#db.prepare("SELECT account_id FROM accounts WHERE account_id IN (?,?) ORDER BY account_id")
        .all(survivor, loser) as Array<{account_id:string}>;
      if (accounts.length !== 2) throw new RangeError("both accounts must still exist");
      const identityOwner = this.#db.prepare("SELECT account_id FROM account_identities WHERE provider=? AND issuer=? AND subject=?")
        .get(proof.provider, proof.issuer, proof.subject) as {account_id:string}|undefined;
      if (identityOwner?.account_id !== loser) throw new RangeError("freshly authenticated identity is not attached to the account being merged");
      const mergeId = randomUUID(), now = checkedNow(this.#clock());
      this.#db.prepare(`INSERT INTO account_merge_audit VALUES(?,?,?,?,?,?,?)`)
        .run(mergeId, survivor, loser, proof.provider, proof.issuer, proof.subject, now);

      // Worker ownership is rewritten to the surviving account by policy.
      // Keep the original distinct-worker evidence so the historical role
      // separation used by adjudication remains inspectable after the merge.
      if (this.#tableExists("validation_job_history")) {
        this.#db.prepare(`INSERT INTO account_merge_validation_evidence(merge_id,job_id,generation,original_account_id,surviving_account_id)
          SELECT ?,job_id,generation,account_id,? FROM validation_job_history WHERE account_id=?`)
          .run(mergeId, survivor, loser);
      }

      this.#db.prepare("UPDATE account_identities SET account_id=? WHERE account_id=?").run(survivor, loser);
      this.#db.prepare("UPDATE better_auth_account_mappings SET account_id=? WHERE account_id=?").run(survivor, loser);
      this.#db.prepare("UPDATE account_sessions SET account_id=? WHERE account_id=?").run(survivor, loser);
      if (this.#tableExists("app_guest_account_memberships")) this.#db.prepare("UPDATE app_guest_account_memberships SET account_id=? WHERE account_id=?").run(survivor, loser);
      if (this.#tableExists("guest_account_memberships")) this.#db.prepare("UPDATE guest_account_memberships SET account_id=? WHERE account_id=?").run(survivor, loser);
      // This legacy table permits only one guest per account. Its complete
      // many-guest replacement above is authoritative after migration.
      if (this.#tableExists("guest_account_claims")) this.#db.prepare("DELETE FROM guest_account_claims WHERE account_id=?").run(loser);
      this.#mergeContributionOwnership(survivor, loser);
      this.#mergeValidationOwnership(survivor, loser);
      // Authorization is account-scoped and does not have a merge policy:
      // retain the survivor's role and capabilities, then remove the loser's
      // dependent rows before deleting its principal.
      this.#db.prepare("DELETE FROM account_admin_capabilities WHERE account_id=?").run(loser);
      this.#db.prepare("DELETE FROM account_authorization WHERE account_id=?").run(loser);
      this.#db.prepare("DELETE FROM accounts WHERE account_id=?").run(loser);
      this.#invalidateContributionProjection();
    }).immediate();
  }

  #mergeContributionOwnership(survivor: string, loser: string): void {
    if (this.#tableExists("contribution_aliases")) {
      const aliases = this.#db.prepare("SELECT account_id,alias,alias_key,opted_in,deleted FROM contribution_aliases WHERE account_id IN (?,?)")
        .all(survivor, loser) as Array<{account_id:string;alias:string|null;alias_key:string|null;opted_in:number;deleted:number}>;
      const keep = aliases.find(row => row.account_id === survivor), move = aliases.find(row => row.account_id === loser);
      if (move) {
        if (keep) {
          if (keep.alias === null && !keep.deleted && move.alias !== null && !move.deleted) {
            this.#db.prepare("UPDATE contribution_aliases SET alias=?,alias_key=?,opted_in=?,deleted=? WHERE account_id=?")
              .run(move.alias, move.alias_key, move.opted_in, move.deleted, survivor);
          }
          this.#db.prepare("DELETE FROM contribution_aliases WHERE account_id=?").run(loser);
        } else this.#db.prepare("UPDATE contribution_aliases SET account_id=? WHERE account_id=?").run(survivor, loser);
      }
    }
    if (this.#tableExists("contribution_identity_links")) {
      this.#db.prepare(`INSERT OR IGNORE INTO contribution_identity_links(identity_key,identity_kind,account_id)
        SELECT identity_key,identity_kind,? FROM contribution_identity_links WHERE account_id=?`).run(survivor, loser);
      this.#db.prepare("DELETE FROM contribution_identity_links WHERE account_id=?").run(loser);
    }
    for (const table of ["contribution_pending", "contribution_ledger"]) {
      if (this.#tableExists(table)) this.#db.prepare(`UPDATE ${table} SET identity_key=?,identity_kind='account' WHERE identity_key=?`)
        .run(`account:${survivor}`, `account:${loser}`);
    }
    if (this.#tableExists("contribution_profile_settings")) {
      // Proposal 045, Q10: if either account was private, the merged profile is private.
      const settings = this.#db.prepare("SELECT account_id,profile_private,updated_at_ms FROM contribution_profile_settings WHERE account_id IN (?,?)")
        .all(survivor, loser) as Array<{account_id:string;profile_private:number;updated_at_ms:number}>;
      if (settings.length) {
        const profilePrivate = settings.some(row => row.profile_private === 1) ? 1 : 0;
        const updatedAt = Math.max(...settings.map(row => row.updated_at_ms));
        this.#db.prepare(`INSERT INTO contribution_profile_settings(account_id,profile_private,updated_at_ms) VALUES(?,?,?)
          ON CONFLICT(account_id) DO UPDATE SET profile_private=excluded.profile_private,updated_at_ms=excluded.updated_at_ms`)
          .run(survivor, profilePrivate, updatedAt);
        this.#db.prepare("DELETE FROM contribution_profile_settings WHERE account_id=?").run(loser);
      }
    }
    if (this.#tableExists("contribution_daily_totals")) {
      const days = this.#db.prepare("SELECT day,search,validation,ranges FROM contribution_daily_totals WHERE account_id=?")
        .all(loser) as Array<{day:number;search:string;validation:string;ranges:number}>;
      const current = this.#db.prepare("SELECT search,validation,ranges FROM contribution_daily_totals WHERE account_id=? AND day=?");
      const write = this.#db.prepare(`INSERT INTO contribution_daily_totals(account_id,day,search,validation,ranges) VALUES(?,?,?,?,?)
        ON CONFLICT(account_id,day) DO UPDATE SET search=excluded.search,validation=excluded.validation,ranges=excluded.ranges`);
      for (const day of days) {
        const kept = current.get(survivor, day.day) as {search:string;validation:string;ranges:number}|undefined;
        write.run(survivor, day.day, (BigInt(kept?.search ?? "0") + BigInt(day.search)).toString(),
          (BigInt(kept?.validation ?? "0") + BigInt(day.validation)).toString(), (kept?.ranges ?? 0) + day.ranges);
      }
      this.#db.prepare("DELETE FROM contribution_daily_totals WHERE account_id=?").run(loser);
    }
    if (this.#tableExists("contribution_suppressed")) {
      this.#db.prepare("INSERT OR IGNORE INTO contribution_suppressed(identity_key,identity_kind) SELECT ?,identity_kind FROM contribution_suppressed WHERE identity_key=?")
        .run(`account:${survivor}`, `account:${loser}`);
      this.#db.prepare("DELETE FROM contribution_suppressed WHERE identity_key=?").run(`account:${loser}`);
    }
  }

  #mergeValidationOwnership(survivor: string, loser: string): void {
    if (this.#tableExists("validation_accounts")) {
      const columns=this.#db.pragma("table_info(validation_accounts)") as Array<{name:string}>;
      const hasCategories=columns.some(column=>column.name==="search_credit")&&columns.some(column=>column.name==="validation_credit");
      const selection=hasCategories?"reliability,trusted,credit,search_credit,validation_credit":"reliability,trusted,credit";
      const a = this.#db.prepare(`SELECT ${selection} FROM validation_accounts WHERE account_id=?`).get(survivor) as {reliability:number;trusted:number;credit:number;search_credit?:number;validation_credit?:number}|undefined;
      const b = this.#db.prepare(`SELECT ${selection} FROM validation_accounts WHERE account_id=?`).get(loser) as {reliability:number;trusted:number;credit:number;search_credit?:number;validation_credit?:number}|undefined;
      if (a && b) {
        if(hasCategories) this.#db.prepare("UPDATE validation_accounts SET reliability=?,trusted=?,credit=?,search_credit=?,validation_credit=? WHERE account_id=?")
          .run(a.reliability + b.reliability - 5, a.trusted || b.trusted ? 1 : 0, a.credit + b.credit,
            (a.search_credit??0)+(b.search_credit??0),(a.validation_credit??0)+(b.validation_credit??0),survivor);
        else this.#db.prepare("UPDATE validation_accounts SET reliability=?,trusted=?,credit=? WHERE account_id=?")
          .run(a.reliability + b.reliability - 5, a.trusted || b.trusted ? 1 : 0, a.credit + b.credit, survivor);
        this.#db.prepare("DELETE FROM validation_accounts WHERE account_id=?").run(loser);
      } else if (b) this.#db.prepare("UPDATE validation_accounts SET account_id=? WHERE account_id=?").run(survivor, loser);
    }
    for (const table of ["validation_jobs", "validation_job_history", "validation_events"])
      if (this.#tableExists(table)) this.#db.prepare(`UPDATE ${table} SET account_id=? WHERE account_id=?`).run(survivor, loser);
    if (this.#tableExists("account_personal_bests")) mergePersonalBests(this.#db, survivor, loser);
    if (this.#tableExists("account_range_status")) {
      // Live ranges re-derive their buckets from the moved jobs; compacted
      // ranges have no jobs left, so their remaining counts are added directly.
      for (const { range_id } of this.#db.prepare("SELECT range_id FROM range_status_marks WHERE account_id=?").all(loser) as Array<{range_id:string}>)
        syncRangeStatus(this.#db, range_id);
      this.#db.prepare(`INSERT INTO account_range_status (account_id,campaign_id,validated,being_checked,under_review,not_accepted)
          SELECT ?,campaign_id,validated,being_checked,under_review,not_accepted FROM account_range_status WHERE account_id=? AND true
        ON CONFLICT(account_id,campaign_id) DO UPDATE SET validated=validated+excluded.validated,being_checked=being_checked+excluded.being_checked,
          under_review=under_review+excluded.under_review,not_accepted=not_accepted+excluded.not_accepted`).run(survivor, loser);
      this.#db.prepare("DELETE FROM account_range_status WHERE account_id=?").run(loser);
      this.#db.prepare(`INSERT INTO account_recent_ranges (account_id,campaign_id,range_id,ordinal)
          SELECT ?,campaign_id,range_id,ordinal FROM account_recent_ranges WHERE account_id=? AND true
        ON CONFLICT(account_id,campaign_id,range_id) DO UPDATE SET ordinal=MAX(ordinal,excluded.ordinal)`).run(survivor, loser);
      this.#db.prepare("DELETE FROM account_recent_ranges WHERE account_id=?").run(loser);
      this.#db.prepare(`DELETE FROM account_recent_ranges WHERE account_id=? AND (campaign_id,range_id) NOT IN (
          SELECT campaign_id,range_id FROM (SELECT campaign_id,range_id,ROW_NUMBER() OVER (PARTITION BY campaign_id ORDER BY ordinal DESC) AS n
            FROM account_recent_ranges WHERE account_id=?) WHERE n<=?)`).run(survivor, survivor, RECENT_RANGES_PER_ACCOUNT);
    }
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
        this.#db.prepare("INSERT INTO account_authorization (account_id) VALUES (?)").run(accountId);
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
        this.#db.prepare("INSERT INTO account_authorization (account_id) VALUES (?)").run(accountId);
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

  async createOAuthLoginAttempt(attempt: OAuthLoginAttempt): Promise<void> {
    validateOAuthAttempt(attempt);
    this.#db.prepare(`DELETE FROM oauth_login_attempts WHERE state_hash IN
      (SELECT state_hash FROM oauth_login_attempts WHERE expires_at_ms <= ? OR consumed_at_ms IS NOT NULL LIMIT 50)`)
      .run(checkedNow(this.#clock()));
    this.#db.prepare(`INSERT INTO oauth_login_attempts
      (state_hash, provider, expected_origin, code_verifier, nonce, target_account_id, expires_at_ms, consumed_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`).run(attempt.stateHash, attempt.provider, attempt.expectedOrigin,
      attempt.codeVerifier, attempt.nonce, attempt.targetAccountId ?? null, attempt.expiresAtMs);
  }

  async consumeOAuthLoginAttempt(binding: OAuthLoginAttemptBinding): Promise<OAuthLoginAttempt | undefined> {
    validateOAuthBinding(binding);
    const consume = this.#db.transaction(() => {
      const row = this.#db.prepare(`SELECT state_hash, provider, expected_origin, code_verifier, nonce, target_account_id, expires_at_ms, consumed_at_ms
        FROM oauth_login_attempts WHERE state_hash = ?`).get(binding.stateHash) as OAuthAttemptRow | undefined;
      if (!row || row.provider !== binding.provider || row.consumed_at_ms !== null || row.expires_at_ms <= binding.nowMs || row.expected_origin !== binding.expectedOrigin ||
          row.target_account_id !== (binding.targetAccountId ?? null)) return undefined;
      this.#db.prepare("UPDATE oauth_login_attempts SET consumed_at_ms = ? WHERE state_hash = ? AND consumed_at_ms IS NULL")
        .run(binding.nowMs, binding.stateHash);
      return oauthAttempt({ ...row, consumed_at_ms: binding.nowMs });
    });
    return consume.immediate();
  }

  async createMergeChallenge(challenge: {tokenHash:string;survivingAccountId:string;mergedAccountId:string;proof:ProviderIdentity;expiresAtMs:number}): Promise<void> {
    validateTokenHash(challenge.tokenHash); validateIdentity(challenge.proof);
    this.#db.prepare(`INSERT INTO account_merge_challenges(token_hash,surviving_account_id,merged_account_id,proof_provider,proof_issuer,proof_subject,expires_at_ms,consumed_at_ms)
      VALUES(?,?,?,?,?,?,?,NULL)`).run(challenge.tokenHash, challenge.survivingAccountId, challenge.mergedAccountId, challenge.proof.provider,
      challenge.proof.issuer, challenge.proof.subject, checkedNow(challenge.expiresAtMs));
  }

  async consumeMergeChallenge(tokenHash:string,survivingAccountId:string,nowMs:number): Promise<{mergedAccountId:string;proof:ProviderIdentity}|undefined> {
    validateTokenHash(tokenHash); text(survivingAccountId,"survivingAccountId"); checkedNow(nowMs);
    return this.#db.transaction(() => {
      const row=this.#db.prepare(`SELECT merged_account_id,proof_provider,proof_issuer,proof_subject FROM account_merge_challenges
        WHERE token_hash=? AND surviving_account_id=? AND expires_at_ms>? AND consumed_at_ms IS NULL`).get(tokenHash,survivingAccountId,nowMs) as any;
      if(!row)return undefined;
      const changed=this.#db.prepare("UPDATE account_merge_challenges SET consumed_at_ms=? WHERE token_hash=? AND consumed_at_ms IS NULL").run(nowMs,tokenHash);
      return changed.changes ? {mergedAccountId:row.merged_account_id,proof:{provider:row.proof_provider,issuer:row.proof_issuer,subject:row.proof_subject}} : undefined;
    }).immediate();
  }

  async readMergeChallenge(tokenHash:string,survivingAccountId:string,nowMs:number): Promise<{mergedAccountId:string;proof:ProviderIdentity}|undefined> {
    validateTokenHash(tokenHash); text(survivingAccountId,"survivingAccountId"); checkedNow(nowMs);
    const row=this.#db.prepare(`SELECT merged_account_id,proof_provider,proof_issuer,proof_subject FROM account_merge_challenges
      WHERE token_hash=? AND surviving_account_id=? AND expires_at_ms>? AND consumed_at_ms IS NULL`).get(tokenHash,survivingAccountId,nowMs) as any;
    return row ? {mergedAccountId:row.merged_account_id,proof:{provider:row.proof_provider,issuer:row.proof_issuer,subject:row.proof_subject}} : undefined;
  }

  #invalidateContributionProjection(): void {
    const exists = this.#db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name='contribution_snapshot_meta'").get();
    if (!exists) return;
    this.#db.prepare("UPDATE contribution_snapshot_meta SET revision=revision+1 WHERE meta_key='public'").run();
    this.#db.prepare("DELETE FROM contribution_snapshots WHERE snapshot_key='public'").run();
    this.#db.prepare("DELETE FROM contribution_snapshot_build WHERE build_key='public'").run();
    this.#db.prepare("DELETE FROM contribution_snapshot_build_totals").run();
    this.#db.prepare("DELETE FROM contribution_snapshot_build_accounts").run();
    for (const table of ["contribution_profile_snapshot", "contribution_profile_build"])
      if (this.#tableExists(table)) this.#db.prepare(`DELETE FROM ${table}`).run();
  }
}

function validateOAuthAttempt(attempt: OAuthLoginAttempt): void {
  validateOAuthBinding({ stateHash: attempt.stateHash, provider: attempt.provider, expectedOrigin: attempt.expectedOrigin, nowMs: 0,
    targetAccountId: attempt.targetAccountId ?? null });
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
  if (binding.targetAccountId !== undefined && binding.targetAccountId !== null) text(binding.targetAccountId, "targetAccountId");
  checkedNow(binding.nowMs);
}
function oauthAttempt(row: OAuthAttemptRow): OAuthLoginAttempt {
  return { stateHash: row.state_hash, provider: row.provider, expectedOrigin: row.expected_origin,
    codeVerifier: row.code_verifier, nonce: row.nonce,
    expiresAtMs: row.expires_at_ms, consumedAtMs: row.consumed_at_ms, targetAccountId: row.target_account_id };
}

interface AccountRow { account_id: string; provider: string; issuer: string; subject: string; created_at_ms: number; robohash_id: string; }
interface SessionRow { account_id: string; created_at_ms: number; expires_at_ms: number; revoked_at_ms: number | null; }
interface OAuthAttemptRow { state_hash: string; provider: "google" | "github"; expected_origin: string;
  code_verifier: string; nonce: string | null; target_account_id: string | null; expires_at_ms: number; consumed_at_ms: number | null; }
function account(row: AccountRow): Account {
  return { accountId: row.account_id, robohashId: row.robohash_id, identity: { provider: row.provider as ProviderIdentity["provider"], issuer: row.issuer, subject: row.subject }, createdAt: iso(row.created_at_ms) };
}
function session(row: SessionRow): AccountSession {
  return { accountId: row.account_id, createdAt: iso(row.created_at_ms), expiresAt: iso(row.expires_at_ms),
    revokedAt: row.revoked_at_ms === null ? null : iso(row.revoked_at_ms) };
}

interface AuthorizationRow { account_id: string; role: string; trust_status: string; candidate_access: string; authorization_version: number;
  trust_changed_at_ms: number | null; trust_changed_by_account_id: string | null; trust_reason: string | null; email: string | null; }
interface AuditRow { event_id: string; actor_account_id: string; target_account_id: string; action: string; old_value_json: string; new_value_json: string;
  reason: string; request_id: string; created_at_ms: number; }
function authorization(row: AuthorizationRow, capabilities: AdminCapability[]): AccountAuthorization {
  if (!(row.role === "user" || row.role === "administrator") || !(row.trust_status === "untrusted" || row.trust_status === "trusted") ||
      !(row.candidate_access === "allowed" || row.candidate_access === "blocked")) throw new TypeError("stored authorization state is invalid");
  return { accountId: row.account_id, role: row.role, trustStatus: row.trust_status, candidateAccess: row.candidate_access,
    capabilities, authorizationVersion: row.authorization_version,
    trustChangedAt: row.trust_changed_at_ms === null ? null : iso(row.trust_changed_at_ms),
    trustChangedByAccountId: row.trust_changed_by_account_id, trustReason: row.trust_reason };
}
function capability(value: string): AdminCapability {
  const known: AdminCapability[] = ["accounts.grant_admin", "accounts.manage_admin_capabilities", "accounts.set_trusted",
    "campaign.block_candidates", "campaign.manage", "campaign.reset", "validation.read", "admin.audit.read"];
  if (!known.includes(value as AdminCapability)) throw new TypeError(`unsupported administrator capability: ${value}`);
  return value as AdminCapability;
}
function auditAction(value: string): AdminAuditEvent["action"] {
  const known: AdminAuditEvent["action"][] = ["role.changed", "trust.changed", "candidate_access.changed", "capabilities.changed", "authorization.bootstrapped"];
  if (!known.includes(value as AdminAuditEvent["action"])) throw new TypeError(`unsupported administrator audit action: ${value}`);
  return value as AdminAuditEvent["action"];
}
function valueFor(state: AccountAuthorization, action: AdminAuditEvent["action"]): unknown {
  switch (action) {
    case "role.changed": return state.role;
    case "trust.changed": return state.trustStatus;
    case "candidate_access.changed": return state.candidateAccess;
    case "capabilities.changed": return state.capabilities;
    default: return null;
  }
}

function iso(value: number): string { return new Date(checkedNow(value)).toISOString(); }
function text(value: string, name: string): void {
  if (typeof value !== "string" || !value || value.length > 2048) throw new TypeError(`${name} must be a non-empty bounded string`);
}
