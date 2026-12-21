import type Database from "better-sqlite3";

/**
 * Delete records that only grow with time (Proposal 046, "Grows with time").
 *
 * Expired sessions, tokens and challenges are already refused, so deleting
 * them a day later cannot sign anyone out early; the day keeps them around
 * for support questions. Dispatched outbox rows are kept for an hour.
 *
 * Each table is deleted in batches of `batchSize` rows, one short
 * transaction per batch, until nothing due is left or `maxBatches` is used.
 */
export const EXPIRED_RECORD_GRACE_MS = 24 * 60 * 60 * 1000;
export const DISPATCHED_OUTBOX_GRACE_MS = 60 * 60 * 1000;

interface Rule { table: string; where: string; parameters: (nowMs: number) => unknown[] }

const iso = (ms: number) => new Date(ms).toISOString();

const RULES: Rule[] = [
  { table: "account_sessions", where: "expires_at_ms <= ? OR (revoked_at_ms IS NOT NULL AND revoked_at_ms <= ?)",
    parameters: now => [now - EXPIRED_RECORD_GRACE_MS, now - EXPIRED_RECORD_GRACE_MS] },
  { table: "native_access_tokens", where: "expires_at_ms <= ?", parameters: now => [now - EXPIRED_RECORD_GRACE_MS] },
  // An authorization that issued device credentials stays: the credentials and
  // their tokens reference it, and it is bounded by the number of devices.
  { table: "native_device_authorizations", where: `expires_at_ms <= ?
      AND NOT EXISTS (SELECT 1 FROM native_device_credentials c WHERE c.device_id=native_device_authorizations.device_id)
      AND NOT EXISTS (SELECT 1 FROM native_access_tokens t WHERE t.device_id=native_device_authorizations.device_id)`,
    parameters: now => [now - EXPIRED_RECORD_GRACE_MS] },
  { table: "oauth_login_attempts", where: "expires_at_ms <= ?", parameters: now => [now - EXPIRED_RECORD_GRACE_MS] },
  { table: "account_merge_challenges", where: "expires_at_ms <= ? OR (consumed_at_ms IS NOT NULL AND consumed_at_ms <= ?)",
    parameters: now => [now - EXPIRED_RECORD_GRACE_MS, now - EXPIRED_RECORD_GRACE_MS] },
  // Email sign-in (better-auth) stores expiry as ISO-8601 UTC text, which sorts by time.
  { table: "session", where: `"expiresAt" <= ?`, parameters: now => [iso(now - EXPIRED_RECORD_GRACE_MS)] },
  { table: "verification", where: `"expiresAt" <= ?`, parameters: now => [iso(now - EXPIRED_RECORD_GRACE_MS)] },
  { table: "outbox", where: "dispatched_at_ms IS NOT NULL AND dispatched_at_ms <= ?", parameters: now => [now - DISPATCHED_OUTBOX_GRACE_MS] },
];

export function deleteExpiredRecords(db: Database.Database, nowMs: number, options: { batchSize?: number; maxBatches?: number } = {}): Record<string, number> {
  const batchSize = options.batchSize ?? 500, maxBatches = options.maxBatches ?? 200;
  const deleted: Record<string, number> = {};
  let batches = 0;
  for (const rule of RULES) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(rule.table)) continue;
    const statement = db.prepare(`DELETE FROM "${rule.table}" WHERE rowid IN (SELECT rowid FROM "${rule.table}" WHERE ${rule.where} LIMIT ?)`);
    let total = 0;
    while (batches < maxBatches) {
      batches++;
      const changes = db.transaction(() => statement.run(...rule.parameters(nowMs), batchSize).changes).immediate();
      total += changes;
      if (changes < batchSize) break;
    }
    if (total) deleted[rule.table] = total;
  }
  return deleted;
}
