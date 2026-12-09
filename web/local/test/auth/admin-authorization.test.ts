import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { AccountService, ADMIN_CAPABILITIES } from "../../../../shared/account.ts";
import { LocalDomainService } from "../../src/server/local-service.ts";
import { SqliteAccountStore } from "../../src/auth/account-store.ts";

test("SQLite authorization defaults, version conflicts, bootstrap idempotency, and append-only audit", async t => {
  const directory = mkdtempSync(join(tmpdir(), "admin-authorization-"));
  const path = join(directory, "campaign.sqlite");
  const domain = new LocalDomainService(path);
  let now = 2_000;
  const store = new SqliteAccountStore(path, { clock: () => now });
  const accounts = new AccountService(store, { idFactory: () => "admin-account", clock: () => now });
  t.after(() => { store.close(); domain.close(); rmSync(directory, { recursive: true, force: true }); });

  const account = await accounts.signIn({ provider: "google", issuer: "https://accounts.google.com", subject: "admin-subject" });
  assert.deepEqual(await store.authorizationForAccount(account.accountId), {
    accountId: "admin-account", role: "user", trustStatus: "untrusted", candidateAccess: "allowed", capabilities: [],
    authorizationVersion: 1, trustChangedAt: null, trustChangedByAccountId: null, trustReason: null,
  });

  const bootstrapped = await store.ensureAuthorization(account.accountId, { role: "administrator", capabilities: [...ADMIN_CAPABILITIES] });
  assert.equal(bootstrapped.authorizationVersion, 2);
  assert.equal(bootstrapped.role, "administrator");
  assert.deepEqual(bootstrapped.capabilities, [...ADMIN_CAPABILITIES].sort());
  now++;
  assert.equal((await store.ensureAuthorization(account.accountId, { role: "administrator", capabilities: [...ADMIN_CAPABILITIES] })).authorizationVersion,
    2, "repeating the same fixture setup does not create another change");

  const updated = await store.setTrustStatus({ actorAccountId: account.accountId, targetAccountId: account.accountId,
    reason: "Reviewed identity", requestId: "trust-1", expectedVersion: 2, trustStatus: "trusted" });
  assert.equal(updated.authorizationVersion, 3);
  assert.equal(updated.trustChangedByAccountId, account.accountId);
  assert.equal(updated.trustReason, "Reviewed identity");
  assert.equal(updated.trustChangedAt, new Date(now).toISOString());
  await assert.rejects(store.setCandidateAccess({ actorAccountId: account.accountId, targetAccountId: account.accountId,
    reason: "stale write", requestId: "stale-1", expectedVersion: 2, candidateAccess: "blocked" }), /authorization version conflict/);

  const audit = await store.auditHistory({ targetAccountId: account.accountId });
  assert.deepEqual(audit.map(event => event.action), ["trust.changed", "authorization.bootstrapped"]);
  assert.equal(audit[0]?.reason, "Reviewed identity");
  assert.equal(audit[0]?.requestId, "trust-1");
  assert.deepEqual(audit[0]?.oldValue, "untrusted");
  assert.deepEqual(audit[0]?.newValue, "trusted");
  const inspect = new Database(path);
  try {
    assert.throws(() => inspect.prepare("UPDATE admin_audit_events SET reason='edited' WHERE event_id='trust-1'").run(), /append-only/);
    assert.throws(() => inspect.prepare("DELETE FROM admin_audit_events WHERE event_id='trust-1'").run(), /append-only/);
  } finally { inspect.close(); }
  assert.equal((await store.auditHistory({ targetAccountId: account.accountId })).length, 2);
});
