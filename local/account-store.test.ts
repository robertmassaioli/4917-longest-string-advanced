import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AccountService } from "../shared/account.ts";
import { LocalDomainService } from "./local-service.ts";
import { SqliteAccountStore } from "./account-store.ts";
import { registerAccountStoreContract } from "../coordinator/testing/account-store.contract.ts";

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
  domain.createGuest("guest-race");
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
  assert.equal(await store.guestForAccount("account-r"), "guest-rollback");
  assert.equal(await store.accountForGuest("guest-rollback"), "account-r");
  await assert.rejects(store.claimGuest("missing-guest", "account-r"), /guest/i);
});
