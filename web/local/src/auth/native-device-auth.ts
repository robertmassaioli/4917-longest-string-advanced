import { createHash, randomBytes, randomUUID } from "node:crypto";
import Database from "better-sqlite3";

const SCOPES = ["campaign:read", "campaign:lease", "campaign:submit"] as const;
const DEVICE_CODE_TTL_MS = 15 * 60_000;
const ACCESS_TOKEN_TTL_MS = 15 * 60_000;
const REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60_000;
const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export type NativeDevicePoll =
  | { status: "authorization_pending" | "slow_down" | "access_denied" | "expired_token" }
  | { status: "authorized"; accessToken: string; refreshToken: string; expiresIn: number; accountId: string; deviceId: string; scopes: string[] };

/** RFC 8628 style device authorization with hashed one-time and bearer credentials at rest. */
export class SqliteNativeDeviceAuth {
  readonly #db: Database.Database;
  constructor(databasePath: string) {
    this.#db = new Database(databasePath);
    this.#db.pragma("journal_mode = WAL");
    this.#db.pragma("foreign_keys = ON");
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS native_device_authorizations (
        device_id TEXT PRIMARY KEY, device_code_hash TEXT NOT NULL UNIQUE, user_code_hash TEXT NOT NULL UNIQUE,
        device_name TEXT NOT NULL, created_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL,
        last_poll_at_ms INTEGER, status TEXT NOT NULL CHECK(status IN ('pending','approved','denied','consumed')),
        account_id TEXT
      );
      CREATE INDEX IF NOT EXISTS native_device_auth_expiry ON native_device_authorizations(expires_at_ms);
      CREATE TABLE IF NOT EXISTS native_device_credentials (
        device_id TEXT PRIMARY KEY REFERENCES native_device_authorizations(device_id), account_id TEXT NOT NULL,
        refresh_token_hash TEXT NOT NULL UNIQUE, refresh_expires_at_ms INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL, revoked_at_ms INTEGER
      );
      CREATE TABLE IF NOT EXISTS native_access_tokens (
        token_hash TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES native_device_authorizations(device_id),
        account_id TEXT NOT NULL, expires_at_ms INTEGER NOT NULL, created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS native_access_expiry ON native_access_tokens(expires_at_ms);
    `);
  }

  createAuthorization(deviceName: string, now = Date.now()): { deviceCode: string; userCode: string; verificationPath: string; expiresIn: number; interval: number } {
    const name = deviceName.trim();
    if (!name || name.length > 80) throw new TypeError("device name must contain 1 to 80 characters");
    const deviceCode = randomBytes(32).toString("base64url");
    const userCode = randomCode();
    const deviceId = randomUUID();
    this.#db.prepare(`INSERT INTO native_device_authorizations
      (device_id,device_code_hash,user_code_hash,device_name,created_at_ms,expires_at_ms,status)
      VALUES(?,?,?,?,?,?,'pending')`).run(deviceId, digest(deviceCode), digest(userCode), name, now, now + DEVICE_CODE_TTL_MS);
    return { deviceCode, userCode, verificationPath: `/api/native/device/verify?user_code=${encodeURIComponent(userCode)}`,
      expiresIn: DEVICE_CODE_TTL_MS / 1000, interval: 5 };
  }

  approveUserCode(accountId: string, userCode: string, approved: boolean, now = Date.now()): boolean {
    const normalized = normalizeUserCode(userCode);
    if (!accountId || !normalized) return false;
    const result = this.#db.prepare(`UPDATE native_device_authorizations SET status=?, account_id=?
      WHERE user_code_hash=? AND status='pending' AND expires_at_ms>?`)
      .run(approved ? "approved" : "denied", approved ? accountId : null, digest(normalized), now);
    return result.changes === 1;
  }

  poll(deviceCode: string, now = Date.now()): NativeDevicePoll {
    const row = this.#db.prepare(`SELECT device_id,account_id,status,expires_at_ms,last_poll_at_ms
      FROM native_device_authorizations WHERE device_code_hash=?`).get(digest(deviceCode)) as
      { device_id: string; account_id: string | null; status: string; expires_at_ms: number; last_poll_at_ms: number | null } | undefined;
    if (!row || row.expires_at_ms <= now) return { status: "expired_token" };
    if (row.last_poll_at_ms !== null && now - row.last_poll_at_ms < 5_000) {
      this.#db.prepare("UPDATE native_device_authorizations SET last_poll_at_ms=? WHERE device_id=?").run(now, row.device_id);
      return { status: "slow_down" };
    }
    this.#db.prepare("UPDATE native_device_authorizations SET last_poll_at_ms=? WHERE device_id=?").run(now, row.device_id);
    if (row.status === "denied") return { status: "access_denied" };
    if (row.status !== "approved" || !row.account_id) return { status: "authorization_pending" };
    const accessToken = randomBytes(32).toString("base64url");
    const refreshToken = randomBytes(48).toString("base64url");
    this.#db.transaction(() => {
      this.#db.prepare("UPDATE native_device_authorizations SET status='consumed' WHERE device_id=? AND status='approved'").run(row.device_id);
      this.#db.prepare(`INSERT INTO native_device_credentials(device_id,account_id,refresh_token_hash,refresh_expires_at_ms,created_at_ms)
        VALUES(?,?,?,?,?)`).run(row.device_id, row.account_id, digest(refreshToken), now + REFRESH_TOKEN_TTL_MS, now);
      this.#db.prepare("INSERT INTO native_access_tokens(token_hash,device_id,account_id,expires_at_ms,created_at_ms) VALUES(?,?,?,?,?)")
        .run(digest(accessToken), row.device_id, row.account_id, now + ACCESS_TOKEN_TTL_MS, now);
    })();
    return { status: "authorized", accessToken, refreshToken, expiresIn: ACCESS_TOKEN_TTL_MS / 1000,
      accountId: row.account_id, deviceId: row.device_id, scopes: [...SCOPES] };
  }

  refresh(refreshToken: string, now = Date.now()): NativeDevicePoll {
    const row = this.#db.prepare(`SELECT device_id,account_id,refresh_expires_at_ms,revoked_at_ms
      FROM native_device_credentials WHERE refresh_token_hash=?`).get(digest(refreshToken)) as
      { device_id: string; account_id: string; refresh_expires_at_ms: number; revoked_at_ms: number | null } | undefined;
    if (!row || row.revoked_at_ms !== null || row.refresh_expires_at_ms <= now) return { status: "expired_token" };
    const nextAccess = randomBytes(32).toString("base64url"), nextRefresh = randomBytes(48).toString("base64url");
    this.#db.transaction(() => {
      const changed = this.#db.prepare(`UPDATE native_device_credentials SET refresh_token_hash=?,refresh_expires_at_ms=?
        WHERE device_id=? AND refresh_token_hash=? AND revoked_at_ms IS NULL`).run(digest(nextRefresh), now + REFRESH_TOKEN_TTL_MS, row.device_id, digest(refreshToken));
      if (changed.changes !== 1) throw new Error("refresh credential was already rotated");
      this.#db.prepare("INSERT INTO native_access_tokens(token_hash,device_id,account_id,expires_at_ms,created_at_ms) VALUES(?,?,?,?,?)")
        .run(digest(nextAccess), row.device_id, row.account_id, now + ACCESS_TOKEN_TTL_MS, now);
    })();
    return { status: "authorized", accessToken: nextAccess, refreshToken: nextRefresh,
      expiresIn: ACCESS_TOKEN_TTL_MS / 1000, accountId: row.account_id, deviceId: row.device_id, scopes: [...SCOPES] };
  }

  accountForAccessToken(token: string, now = Date.now()): { accountId: string; deviceId: string } | undefined {
    if (!token) return undefined;
    const row = this.#db.prepare(`SELECT t.account_id,t.device_id FROM native_access_tokens t
      JOIN native_device_credentials c ON c.device_id=t.device_id
      WHERE t.token_hash=? AND t.expires_at_ms>? AND c.revoked_at_ms IS NULL AND c.refresh_expires_at_ms>?`)
      .get(digest(token), now, now) as { account_id: string; device_id: string } | undefined;
    return row && { accountId: row.account_id, deviceId: row.device_id };
  }

  listDevices(accountId: string): Array<{ deviceId: string; name: string; createdAt: number; lastAuthorizedAt: number }> {
    return this.#db.prepare(`SELECT a.device_id AS deviceId,a.device_name AS name,a.created_at_ms AS createdAt,
      c.created_at_ms AS lastAuthorizedAt FROM native_device_authorizations a JOIN native_device_credentials c USING(device_id)
      WHERE c.account_id=? AND c.revoked_at_ms IS NULL ORDER BY c.created_at_ms DESC`).all(accountId) as
      Array<{ deviceId: string; name: string; createdAt: number; lastAuthorizedAt: number }>;
  }

  revokeDevice(accountId: string, deviceId: string, now = Date.now()): boolean {
    const changed = this.#db.prepare(`UPDATE native_device_credentials SET revoked_at_ms=?
      WHERE account_id=? AND device_id=? AND revoked_at_ms IS NULL`).run(now, accountId, deviceId);
    return changed.changes === 1;
  }

  revokeRefreshToken(refreshToken: string, now = Date.now()): void {
    this.#db.prepare(`UPDATE native_device_credentials SET revoked_at_ms=? WHERE refresh_token_hash=? AND revoked_at_ms IS NULL`)
      .run(now, digest(refreshToken));
  }

  close(): void { this.#db.close(); }
}

function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function normalizeUserCode(value: string): string | undefined {
  const normalized = value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return /^[A-HJ-NP-Z2-9]{8}$/.test(normalized) ? normalized : undefined;
}
function randomCode(): string {
  const bytes = randomBytes(8);
  return Array.from(bytes, byte => USER_CODE_ALPHABET[byte % USER_CODE_ALPHABET.length]).join("");
}
