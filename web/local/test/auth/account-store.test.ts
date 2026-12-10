import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import test from "node:test";
import Database from "better-sqlite3";
import { AccountService } from "../../../../shared/account.ts";
import { LocalDomainService } from "../../src/server/local-service.ts";
import { SqliteAccountStore } from "../../src/auth/account-store.ts";
import { registerAccountStoreContract } from "../../../../coordinator/testing/account-store.contract.ts";

registerAccountStoreContract("SQLite", async () => {
  const directory = mkdtempSync(join(tmpdir(), "account-contract-"));
  const path = join(directory, "campaign.sqlite");
  const domain = new LocalDomainService(path);
  const store = new SqliteAccountStore(path);
  return { store, close: () => {
    store.close(); domain.close(); rmSync(directory, { recursive: true, force: true });
  } };
});

test("SQLite canonical-account upgrade refuses to retire app_accounts with an orphaned Better Auth mapping", async t => {
  const directory = mkdtempSync(join(tmpdir(), "canonical-accounts-orphan-"));
  const path = join(directory, "campaign.sqlite");
  const domain = new LocalDomainService(path);
  const legacy = new Database(path);
  legacy.exec(`CREATE TABLE app_accounts (account_id TEXT PRIMARY KEY, created_at_ms INTEGER NOT NULL);
    CREATE TABLE better_auth_account_mappings (
      better_auth_user_id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES app_accounts(account_id), created_at_ms INTEGER NOT NULL
    );
    PRAGMA foreign_keys=OFF;
    INSERT INTO better_auth_account_mappings VALUES ('orphan-user', 'missing-account', 1100);`);
  legacy.close();
  t.after(() => { domain.close(); rmSync(directory, { recursive: true, force: true }); });
  assert.throws(() => new SqliteAccountStore(path), /dependent Better Auth mappings/);
  const inspect = new Database(path, { readonly: true });
  try { assert.ok(inspect.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_accounts'").get()); }
  finally { inspect.close(); }
});

test("legacy guest bindings are removed while OAuth state and Better Auth sessions survive startup", async t => {
  const directory = mkdtempSync(join(tmpdir(), "account-guest-cleanup-"));
  const path = join(directory, "campaign.sqlite");
  const legacy = new Database(path);
  const stateHash = createHash("sha256").update("legacy-oauth-state").digest("hex");
  legacy.exec(`CREATE TABLE oauth_login_attempts (
      state_hash TEXT PRIMARY KEY, provider TEXT NOT NULL, expected_origin TEXT NOT NULL, code_verifier TEXT NOT NULL, nonce TEXT,
      guest_id TEXT, guest_session_token_hash TEXT, expires_at_ms INTEGER NOT NULL, consumed_at_ms INTEGER
    );
    CREATE TABLE user (id TEXT PRIMARY KEY, email TEXT NOT NULL);
    CREATE TABLE session (id TEXT PRIMARY KEY, user_id TEXT NOT NULL);
    CREATE TABLE guest_account_memberships (guest_id TEXT, account_id TEXT);
    CREATE TABLE contribution_identity_links (identity_key TEXT PRIMARY KEY, account_id TEXT);
    INSERT INTO oauth_login_attempts VALUES ('${stateHash}','google','https://example.test','${"v".repeat(64)}','${"n".repeat(32)}','legacy-guest','legacy-token-hash',90000,NULL);
    INSERT INTO user VALUES ('better-auth-user','person@example.test');
    INSERT INTO session VALUES ('better-auth-session','better-auth-user');
    INSERT INTO guest_account_memberships VALUES ('legacy-guest','legacy-account');
    INSERT INTO contribution_identity_links VALUES ('guest:legacy-guest','legacy-account');`);
  legacy.close();
  const store = new SqliteAccountStore(path);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const inspect = new Database(path, { readonly: true });
  try {
    const attempt = inspect.prepare("SELECT * FROM oauth_login_attempts WHERE state_hash=?").get(stateHash) as Record<string, unknown>;
    assert.equal(attempt.provider, "google");
    assert.equal(attempt.expected_origin, "https://example.test");
    assert.equal(attempt.code_verifier, "v".repeat(64));
    assert.equal(attempt.nonce, "n".repeat(32));
    assert.equal(attempt.expires_at_ms, 90000);
    assert.equal(attempt.consumed_at_ms, null);
    assert.equal("guest_id" in attempt, false);
    assert.equal(inspect.prepare("SELECT count(*) AS count FROM user").get().count, 1);
    assert.equal(inspect.prepare("SELECT count(*) AS count FROM session").get().count, 1);
    assert.equal(inspect.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guest_account_memberships'").get(), undefined);
    assert.equal(inspect.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='contribution_identity_links'").get(), undefined);
  } finally { inspect.close(); }
});

test("SQLite OAuth attempts preserve independent state and consume exactly once", async t => {
  const directory = mkdtempSync(join(tmpdir(), "account-oauth-"));
  const path = join(directory, "campaign.sqlite");
  const domain = new LocalDomainService(path);
  let now = 50_000;
  const store = new SqliteAccountStore(path, { clock: () => now });
  t.after(() => { store.close(); domain.close(); rmSync(directory, { recursive: true, force: true }); });
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const attempt = { stateHash: hash("oauth-state"), provider: "google" as const, expectedOrigin: "https://example.test",
    codeVerifier: "v".repeat(64), nonce: "n".repeat(32), expiresAtMs: now + 1000, consumedAtMs: null };
  await store.createOAuthLoginAttempt(attempt);
  const binding = { stateHash: attempt.stateHash, provider: attempt.provider, expectedOrigin: attempt.expectedOrigin, nowMs: now };
  const results = await Promise.all([store.consumeOAuthLoginAttempt(binding), store.consumeOAuthLoginAttempt(binding)]);
  assert.equal(results.filter(Boolean).length, 1, "only one callback consumes a state");
  assert.equal(await store.consumeOAuthLoginAttempt(binding), undefined, "callback replay is denied");
  const expired = { ...attempt, stateHash: hash("expired-state"), expiresAtMs: now + 1 };
  await store.createOAuthLoginAttempt(expired);
  now += 1;
  assert.equal(await store.consumeOAuthLoginAttempt({ ...binding, stateHash: expired.stateHash, nowMs: now }), undefined,
    "attempt is expired at the exact deadline");
});
