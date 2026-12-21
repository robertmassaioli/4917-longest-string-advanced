import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { deleteExpiredRecords } from "../../src/server/expiring-records.ts";
import { FileObjectStore } from "../../src/stores/file-object-store.ts";

const DAY = 86_400_000, HOUR = 3_600_000, NOW = 1_800_000_000_000;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

test("records are deleted a day after they expire, and dispatched outbox rows an hour after dispatch", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE account_sessions (token_hash TEXT PRIMARY KEY, expires_at_ms INTEGER NOT NULL, revoked_at_ms INTEGER);
    CREATE TABLE native_device_authorizations (device_id TEXT PRIMARY KEY, expires_at_ms INTEGER NOT NULL);
    CREATE TABLE native_device_credentials (device_id TEXT PRIMARY KEY REFERENCES native_device_authorizations(device_id));
    CREATE TABLE native_access_tokens (token_hash TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES native_device_authorizations(device_id),
      expires_at_ms INTEGER NOT NULL);
    CREATE TABLE oauth_login_attempts (state_hash TEXT PRIMARY KEY, expires_at_ms INTEGER NOT NULL);
    CREATE TABLE account_merge_challenges (token_hash TEXT PRIMARY KEY, expires_at_ms INTEGER NOT NULL, consumed_at_ms INTEGER);
    CREATE TABLE "session" (id TEXT PRIMARY KEY, "expiresAt" DATE NOT NULL);
    CREATE TABLE verification (id TEXT PRIMARY KEY, "expiresAt" DATE NOT NULL);
    CREATE TABLE outbox (outbox_id TEXT PRIMARY KEY, dispatched_at_ms INTEGER);`);
  db.pragma("foreign_keys = ON");
  const old = NOW - DAY - 1, recent = NOW - DAY + 60_000;
  db.prepare("INSERT INTO account_sessions VALUES ('expired',?,NULL),('revoked',?,?),('live',?,NULL),('just-expired',?,NULL)")
    .run(old, NOW + DAY, old, NOW + DAY, recent);
  db.prepare("INSERT INTO native_device_authorizations VALUES ('abandoned',?),('device',?),('pending',?)").run(old, old, NOW + 60_000);
  db.prepare("INSERT INTO native_device_credentials VALUES ('device')").run();
  db.prepare("INSERT INTO native_access_tokens VALUES ('old-token','device',?),('live-token','device',?)").run(old, NOW + HOUR);
  db.prepare("INSERT INTO oauth_login_attempts VALUES ('old',?),('new',?)").run(old, NOW - 60_000);
  db.prepare("INSERT INTO account_merge_challenges VALUES ('expired',?,NULL),('used',?,?),('open',?,NULL)").run(old, NOW + DAY, old, NOW + HOUR);
  db.prepare(`INSERT INTO "session" VALUES ('old',?),('live',?)`).run(new Date(old).toISOString(), new Date(NOW + DAY).toISOString());
  db.prepare("INSERT INTO verification VALUES ('old',?),('live',?)").run(new Date(old).toISOString(), new Date(NOW + 60_000).toISOString());
  db.prepare("INSERT INTO outbox VALUES ('sent',?),('just-sent',?),('pending',NULL)").run(NOW - HOUR - 1, NOW - 60_000);

  assert.deepEqual(deleteExpiredRecords(db, NOW, { batchSize: 1 }), { account_sessions: 2, native_access_tokens: 1,
    native_device_authorizations: 1, oauth_login_attempts: 1, account_merge_challenges: 2, session: 1, verification: 1, outbox: 1 });
  const ids = (table: string, column: string) => (db.prepare(`SELECT ${column} AS id FROM "${table}" ORDER BY 1`).all() as Array<{ id: string }>).map(row => row.id);
  assert.deepEqual(ids("account_sessions", "token_hash"), ["just-expired", "live"]);
  assert.deepEqual(ids("native_device_authorizations", "device_id"), ["device", "pending"], "a device with credentials keeps its authorization");
  assert.deepEqual(ids("native_access_tokens", "token_hash"), ["live-token"]);
  assert.deepEqual(ids("oauth_login_attempts", "state_hash"), ["new"]);
  assert.deepEqual(ids("account_merge_challenges", "token_hash"), ["open"]);
  assert.deepEqual(ids("session", "id"), ["live"]);
  assert.deepEqual(ids("verification", "id"), ["live"]);
  assert.deepEqual(ids("outbox", "outbox_id"), ["just-sent", "pending"]);
  assert.deepEqual(deleteExpiredRecords(db, NOW), {}, "a second run finds nothing");
});

test("missing tables are skipped and a run stops after its batch budget", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE oauth_login_attempts (state_hash TEXT PRIMARY KEY, expires_at_ms INTEGER NOT NULL)");
  const insert = db.prepare("INSERT INTO oauth_login_attempts VALUES (?, 0)");
  for (let i = 0; i < 25; i++) insert.run(`s-${i}`);
  assert.deepEqual(deleteExpiredRecords(db, NOW, { batchSize: 10, maxBatches: 2 }), { oauth_login_attempts: 20 });
  assert.deepEqual(deleteExpiredRecords(db, NOW, { batchSize: 10, maxBatches: 2 }), { oauth_login_attempts: 5 });
});

test("the object sweep deletes old unreferenced checkpoints and abandoned temporary files, and nothing else", async t => {
  const root = mkdtempSync(join(tmpdir(), "p046-objects-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new FileObjectStore(root);
  const kept = await store.put(new TextEncoder().encode("referenced"));
  const orphan = await store.put(new TextEncoder().encode("orphan"));
  const fresh = await store.put(new TextEncoder().encode("fresh orphan"));
  const pending = join(root, orphan.sha256.slice(0, 2), ".pending-abandoned");
  writeFileSync(pending, "partial");
  mkdirSync(join(root, "zz"));
  writeFileSync(join(root, "zz", hash("unrelated")), "not ours");
  const old = new Date(Date.now() - 2 * HOUR);
  for (const path of [join(root, kept.sha256.slice(0, 2), kept.sha256), join(root, orphan.sha256.slice(0, 2), orphan.sha256), pending])
    utimesSync(path, old, old);

  const result = store.sweepUnreferenced(sha => sha === kept.sha256, HOUR, 1_000);
  assert.equal(result.deleted, 2);
  assert.ok(existsSync(join(root, kept.sha256.slice(0, 2), kept.sha256)));
  assert.ok(!existsSync(join(root, orphan.sha256.slice(0, 2), orphan.sha256)));
  assert.ok(!existsSync(pending));
  assert.ok(existsSync(join(root, fresh.sha256.slice(0, 2), fresh.sha256)), "an object inside the grace period stays");
  assert.ok(existsSync(join(root, "zz", hash("unrelated"))), "files outside the store's own layout are left alone");

  // Putting the same bytes again renews the object's age, so a sweep cannot race a put that is about to be referenced.
  const again = await store.put(new TextEncoder().encode("referenced"));
  utimesSync(join(root, again.sha256.slice(0, 2), again.sha256), old, old);
  await store.put(new TextEncoder().encode("referenced"));
  assert.equal(store.sweepUnreferenced(() => false, HOUR, 1_000).deleted, 0);
  assert.deepEqual(new FileObjectStore(join(root, "missing")).sweepUnreferenced(() => false, HOUR, 10), { scanned: 0, deleted: 0, deletedBytes: 0 });
});
