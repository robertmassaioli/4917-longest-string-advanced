import Database from "better-sqlite3";
import type { Account, AccountSession, AccountStore, GuestMembershipPage, ProviderIdentity } from "../shared/account.ts";
import { checkedNow, validateIdentity, validateTokenHash } from "../shared/account.ts";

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
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        account_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL CHECK (provider IN ('google', 'github')),
        issuer TEXT NOT NULL,
        subject TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        UNIQUE (provider, issuer, subject)
      );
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
    `);
    // Additively migrate the original one-to-one claim rows into many-to-one memberships.
    this.#db.exec(`INSERT OR IGNORE INTO guest_account_memberships (guest_id, account_id, claimed_at_ms)
      SELECT guest_id, account_id, claimed_at_ms FROM guest_account_claims`);
  }

  close(): void { this.#db.close(); }

  async accountForProvider(identity: ProviderIdentity): Promise<Account | undefined> {
    validateIdentity(identity);
    const row = this.#db.prepare(`SELECT account_id, provider, issuer, subject, created_at_ms FROM accounts
      WHERE provider = ? AND issuer = ? AND subject = ?`).get(identity.provider, identity.issuer, identity.subject) as AccountRow | undefined;
    return row ? account(row) : undefined;
  }

  async createAccount(identity: ProviderIdentity, accountId: string): Promise<Account> {
    validateIdentity(identity);
    text(accountId, "accountId");
    const now = checkedNow(this.#clock());
    try {
      this.#db.prepare("INSERT INTO accounts (account_id, provider, issuer, subject, created_at_ms) VALUES (?, ?, ?, ?, ?)")
        .run(accountId, identity.provider, identity.issuer, identity.subject, now);
    } catch (error) {
      const existing = await this.accountForProvider(identity);
      if (existing) return existing;
      throw error;
    }
    return { accountId, identity: structuredClone(identity), createdAt: new Date(now).toISOString() };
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
      const prior = this.#db.prepare("SELECT account_id FROM guest_account_memberships WHERE guest_id = ?")
        .get(guestId) as { account_id: string } | undefined;
      if (prior) {
        if (prior.account_id === accountId) return "already-linked";
        throw new RangeError("guest is already linked to another account");
      }
      this.#db.prepare("INSERT INTO guest_account_memberships (guest_id, account_id, claimed_at_ms) VALUES (?, ?, ?)")
        .run(guestId, accountId, now);
      return "claimed";
    }).immediate();
  }

  async guestIdsForAccount(accountId: string, limit: number, cursor?: string): Promise<GuestMembershipPage> {
    text(accountId, "accountId"); validatePageLimit(limit);
    const afterGuestId = cursor === undefined ? undefined : decodeMembershipCursor(cursor, accountId);
    const rows = (afterGuestId === undefined
      ? this.#db.prepare(`SELECT guest_id FROM guest_account_memberships WHERE account_id = ? ORDER BY guest_id LIMIT ?`).all(accountId, limit + 1)
      : this.#db.prepare(`SELECT guest_id FROM guest_account_memberships WHERE account_id = ? AND guest_id > ? ORDER BY guest_id LIMIT ?`).all(accountId, afterGuestId, limit + 1)) as Array<{ guest_id: string }>;
    const hasMore = rows.length > limit;
    const guestIds = rows.slice(0, limit).map(row => row.guest_id);
    return { guestIds, nextCursor: hasMore ? encodeMembershipCursor(accountId, guestIds.at(-1)!) : null };
  }

  async accountForGuest(guestId: string): Promise<string | undefined> {
    const row = this.#db.prepare("SELECT account_id FROM guest_account_memberships WHERE guest_id = ?").get(guestId) as { account_id: string } | undefined;
    return row?.account_id;
  }

  async guestExists(guestId: string): Promise<boolean> {
    return !!this.#db.prepare("SELECT 1 AS found FROM guests WHERE guest_id = ?").get(guestId);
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

interface AccountRow { account_id: string; provider: string; issuer: string; subject: string; created_at_ms: number; }
interface SessionRow { account_id: string; created_at_ms: number; expires_at_ms: number; revoked_at_ms: number | null; }
function account(row: AccountRow): Account {
  return { accountId: row.account_id, identity: { provider: row.provider as ProviderIdentity["provider"], issuer: row.issuer, subject: row.subject }, createdAt: iso(row.created_at_ms) };
}
function session(row: SessionRow): AccountSession {
  return { accountId: row.account_id, createdAt: iso(row.created_at_ms), expiresAt: iso(row.expires_at_ms),
    revokedAt: row.revoked_at_ms === null ? null : iso(row.revoked_at_ms) };
}
function iso(value: number): string { return new Date(checkedNow(value)).toISOString(); }
function text(value: string, name: string): void {
  if (typeof value !== "string" || !value || value.length > 2048) throw new TypeError(`${name} must be a non-empty bounded string`);
}
