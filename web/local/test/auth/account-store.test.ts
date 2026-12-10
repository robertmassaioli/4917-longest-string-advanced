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
  return { store, seedGuest: async guestId => { domain.createGuest(guestId); }, close: () => {
    store.close(); domain.close(); rmSync(directory, { recursive: true, force: true });
  } };
});

test("SQLite claim concurrency has one winner and retries after an ambiguous response are idempotent", async t => {
  const directory = mkdtempSync(join(tmpdir(), "account-race-"));
  const path = join(directory, "campaign.sqlite");
  const domain = new LocalDomainService(path);
  const storeA = new SqliteAccountStore(path), storeB = new SqliteAccountStore(path);
  t.after(() => { storeA.close(); storeB.close(); domain.close(); rmSync(directory, { recursive: true, force: true }); });
  domain.createGuest("guest-race"); domain.createGuest("guest-second-device");
  const a = new AccountService(storeA, { idFactory: () => "account-a", clock: () => 50_000 });
  const b = new AccountService(storeB, { idFactory: () => "account-b", clock: () => 50_000 });
  const identity = { provider: "google" as const, issuer: "https://accounts.google.com", subject: "sub-a" };
  await a.signIn(identity); await b.signIn({ ...identity, subject: "sub-b" });
  const attempts = await Promise.allSettled([a.claimCurrentGuest("guest-race", "account-a"), b.claimCurrentGuest("guest-race", "account-b")]);
  assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(attempts.filter(result => result.status === "rejected").length, 1);
  const winner = await storeA.accountForGuest("guest-race");
  assert.ok(winner);
  // Models a committed claim whose HTTP response was lost before the caller saw it.
  assert.equal(await (winner === "account-a" ? a : b).claimCurrentGuest("guest-race", winner), "already-linked");
  assert.equal(await (winner === "account-a" ? a : b).claimCurrentGuest("guest-second-device", winner), "claimed");
  const firstMembershipPage = await (winner === "account-a" ? a : b).guestMemberships(winner, { limit: 1 });
  assert.deepEqual(firstMembershipPage.guestIds, ["guest-race"]);
  assert.ok(firstMembershipPage.nextCursor);
  assert.deepEqual(await (winner === "account-a" ? a : b).guestMemberships(winner, { limit: 1, cursor: firstMembershipPage.nextCursor }), {
    guestIds: ["guest-second-device"], nextCursor: null,
  });
  assert.equal(await a.canReadGuestHistory({ kind: "guest", guestId: "guest-race" }, "guest-race"), true);
  assert.equal(await a.canReadGuestHistory({ kind: "guest", guestId: "guest-race" }, "guest-other"), false);
  assert.equal(await a.canReadGuestHistory({ kind: "account", accountId: winner }, "guest-race"), true);
  assert.equal(await a.canReadGuestHistory({ kind: "account", accountId: winner }, "guest-other"), false);
});

test("SQLite account identity and claim mutations roll back on invalid references", async t => {
  const directory = mkdtempSync(join(tmpdir(), "account-rollback-"));
  const path = join(directory, "campaign.sqlite");
  const domain = new LocalDomainService(path);
  const store = new SqliteAccountStore(path);
  t.after(() => { store.close(); domain.close(); rmSync(directory, { recursive: true, force: true }); });
  domain.createGuest("guest-rollback");
  await store.createAccount({ provider: "google", issuer: "https://accounts.google.com", subject: "rollback" }, "account-r");
  await assert.rejects(store.claimGuest("guest-rollback", "no-account"), /foreign key/i);
  assert.equal(await store.accountForGuest("guest-rollback"), undefined);
  assert.equal(await store.claimGuest("guest-rollback", "account-r"), "claimed", "failed insert left no partial guest reservation");
  assert.deepEqual((await store.guestIdsForAccount("account-r", 10)).guestIds, ["guest-rollback"]);
  assert.equal(await store.accountForGuest("guest-rollback"), "account-r");
  const projection = new Database(path, { readonly: true });
  try { assert.deepEqual(projection.prepare("SELECT identity_key,account_id FROM contribution_identity_links WHERE identity_key='guest:guest-rollback'").get(),
    { identity_key: "guest:guest-rollback", account_id: "account-r" }, "guest claim and contribution projection commit together"); }
  finally { projection.close(); }
  await assert.rejects(store.claimGuest("missing-guest", "account-r"), /guest/i);
});

test("SQLite upgrade additively backfills first-generation one-to-one claims and permits more device guests", async t => {
  const directory = mkdtempSync(join(tmpdir(), "account-migration-"));
  const path = join(directory, "campaign.sqlite");
  const domain = new LocalDomainService(path);
  domain.createGuest("legacy-guest"); domain.createGuest("new-device-guest");
  const legacy = new Database(path);
  legacy.exec(`CREATE TABLE accounts (
    account_id TEXT PRIMARY KEY, provider TEXT NOT NULL, issuer TEXT NOT NULL, subject TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
    UNIQUE (provider, issuer, subject)
  );
  CREATE TABLE guest_account_claims (
    guest_id TEXT PRIMARY KEY REFERENCES guests(guest_id), account_id TEXT NOT NULL UNIQUE REFERENCES accounts(account_id), claimed_at_ms INTEGER NOT NULL
  );
  INSERT INTO accounts VALUES ('legacy-account', 'google', 'https://accounts.google.com', 'legacy-subject', 1000);
  INSERT INTO guest_account_claims VALUES ('legacy-guest', 'legacy-account', 2000);`);
  legacy.close();
  const store = new SqliteAccountStore(path);
  t.after(() => { store.close(); domain.close(); rmSync(directory, { recursive: true, force: true }); });
  assert.equal(await store.accountForGuest("legacy-guest"), "legacy-account");
  assert.equal(await store.claimGuest("new-device-guest", "legacy-account"), "claimed");
  assert.deepEqual((await store.guestIdsForAccount("legacy-account", 10)).guestIds, ["legacy-guest", "new-device-guest"]);
  const inspect = new Database(path, { readonly: true });
  try {
    assert.equal((inspect.prepare("SELECT COUNT(*) AS count FROM guest_account_claims").get() as { count: number }).count, 1,
      "legacy source row remains intact after additive migration");
    assert.equal((inspect.prepare("SELECT account_id FROM contribution_identity_links WHERE identity_key='guest:legacy-guest'").get() as {account_id:string}).account_id,
      "legacy-account", "existing guest memberships are projected into contribution ownership");
  } finally { inspect.close(); }
});

test("SQLite canonical-account upgrade preserves Better Auth IDs and dependent membership rows before retiring app_accounts", async t => {
  const directory = mkdtempSync(join(tmpdir(), "canonical-accounts-"));
  const path = join(directory, "campaign.sqlite");
  const domain = new LocalDomainService(path);
  domain.createGuest("email-guest");
  const legacy = new Database(path);
  legacy.pragma("foreign_keys = ON");
  legacy.exec(`CREATE TABLE app_accounts (account_id TEXT PRIMARY KEY, created_at_ms INTEGER NOT NULL);
    INSERT INTO app_accounts VALUES ('email-account-id', 1000);
    CREATE TABLE better_auth_account_mappings (
      better_auth_user_id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES app_accounts(account_id), created_at_ms INTEGER NOT NULL
    );
    INSERT INTO better_auth_account_mappings VALUES ('better-auth-user', 'email-account-id', 1100);
    CREATE TABLE app_guest_account_memberships (
      guest_id TEXT PRIMARY KEY REFERENCES guests(guest_id), account_id TEXT NOT NULL REFERENCES app_accounts(account_id), claimed_at_ms INTEGER NOT NULL
    );
    INSERT INTO app_guest_account_memberships VALUES ('email-guest', 'email-account-id', 1200);`);
  legacy.close();
  const store = new SqliteAccountStore(path);
  t.after(() => { store.close(); domain.close(); rmSync(directory, { recursive: true, force: true }); });
  assert.equal(await store.accountForBetterAuthUser("better-auth-user"), "email-account-id");
  assert.equal(await store.accountForGuest("email-guest"), "email-account-id");
  const inspect = new Database(path, { readonly: true });
  try {
    assert.equal((inspect.prepare("SELECT created_at_ms FROM accounts WHERE account_id='email-account-id'").get() as {created_at_ms:number}).created_at_ms, 1000);
    assert.equal((inspect.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='app_accounts'").get() as {n:number}).n, 0);
    assert.equal((inspect.prepare("SELECT COUNT(*) AS n FROM pragma_foreign_key_check").get() as {n:number}).n, 0);
  } finally { inspect.close(); }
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
  assert.throws(() => new SqliteAccountStore(path), /dependent Better Auth mappings or guest memberships/);
  const inspect = new Database(path, { readonly: true });
  try { assert.ok(inspect.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_accounts'").get()); }
  finally { inspect.close(); }
});

test("SQLite OAuth attempts bind provider, origin and guest session, then consume exactly once", async t => {
  const directory = mkdtempSync(join(tmpdir(), "account-oauth-"));
  const path = join(directory, "campaign.sqlite");
  const domain = new LocalDomainService(path); domain.createGuest("guest-oauth");
  let now = 50_000;
  const store = new SqliteAccountStore(path, { clock: () => now });
  t.after(() => { store.close(); domain.close(); rmSync(directory, { recursive: true, force: true }); });
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const attempt = { stateHash: hash("oauth-state"), provider: "google" as const, expectedOrigin: "https://example.test",
    guestId: "guest-oauth", guestSessionTokenHash: hash("guest-token"), codeVerifier: "v".repeat(64), nonce: "n".repeat(32),
    expiresAtMs: now + 1000, consumedAtMs: null };
  await store.createOAuthLoginAttempt(attempt);
  const mismatched = await store.consumeOAuthLoginAttempt({ stateHash: attempt.stateHash, provider: attempt.provider, expectedOrigin: attempt.expectedOrigin,
    guestId: attempt.guestId, guestSessionTokenHash: hash("different-token"), nowMs: now });
  assert.equal(mismatched, undefined, "a different browser guest session cannot consume the attempt");
  const binding = { stateHash: attempt.stateHash, provider: attempt.provider, expectedOrigin: attempt.expectedOrigin, guestId: attempt.guestId,
    guestSessionTokenHash: attempt.guestSessionTokenHash, nowMs: now };
  const results = await Promise.all([store.consumeOAuthLoginAttempt(binding), store.consumeOAuthLoginAttempt(binding)]);
  assert.equal(results.filter(Boolean).length, 1, "only one callback consumes a state");
  assert.equal((await store.consumeOAuthLoginAttempt(binding)), undefined, "callback replay is denied");
  const expired = { ...attempt, stateHash: hash("expired-state"), expiresAtMs: now + 1 };
  await store.createOAuthLoginAttempt(expired);
  now += 1;
  assert.equal(await store.consumeOAuthLoginAttempt({ ...binding, stateHash: expired.stateHash, nowMs: now }), undefined,
    "attempt is expired at the exact deadline");
});
