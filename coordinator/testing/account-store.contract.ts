import assert from "node:assert/strict";
import test from "node:test";
import type { AccountStore } from "../../shared/account.ts";

export function registerAccountStoreContract(name: string, create: () => Promise<{
  store: AccountStore; seedGuest(guestId: string): Promise<void>; close?(): Promise<void> | void;
}>) {
  test(`${name}: provider identity is stable and sessions persist only opaque hashes`, async t => {
    const fixture = await create();
    t.after(() => fixture.close?.());
    const identity = { provider: "google" as const, issuer: "https://accounts.google.com", subject: "subject-123" };
    const first = await fixture.store.createAccount(identity, "account-1");
    assert.equal((await fixture.store.accountForProvider(identity))?.accountId, first.accountId);
    await assert.rejects(fixture.store.createAccount({ ...identity, subject: "other-subject" }, "account-1"));
    const hash = "a".repeat(64);
    const now = Date.now();
    const expiresAt = now + 100_000;
    const session = await fixture.store.createAccountSession(hash, first.accountId, expiresAt);
    assert.equal(session.accountId, first.accountId);
    assert.deepEqual(await fixture.store.createAccountSession(hash, first.accountId, expiresAt), session, "retry returns the original session after an ambiguous response");
    await assert.rejects(fixture.store.createAccountSession(hash, "other-account", expiresAt), /session|account/i);
    assert.equal(await fixture.store.accountForSessionHash(hash, now + 99_999), first.accountId);
    assert.equal(await fixture.store.accountForSessionHash(hash, now + 100_000), undefined);
    assert.equal(await fixture.store.revokeAccountSession(hash, now + 90_000), true);
    assert.equal(await fixture.store.accountForSessionHash(hash, now + 90_001), undefined);
  });

  test(`${name}: guest linking is idempotent, keeps guest ownership unique and pages account memberships`, async t => {
    const fixture = await create();
    t.after(() => fixture.close?.());
    await fixture.seedGuest("guest-1"); await fixture.seedGuest("guest-2");
    const one = await fixture.store.createAccount({ provider: "google", issuer: "https://accounts.google.com", subject: "one" }, "account-1");
    const two = await fixture.store.createAccount({ provider: "github", issuer: "https://github.com", subject: "two" }, "account-2");
    assert.equal(await fixture.store.claimGuest("guest-1", one.accountId), "claimed");
    assert.equal(await fixture.store.claimGuest("guest-1", one.accountId), "already-linked");
    assert.equal(await fixture.store.claimGuest("guest-2", one.accountId), "claimed", "one account can link guests from multiple devices");
    assert.equal(await fixture.store.accountForGuest("guest-1"), "account-1");
    await assert.rejects(fixture.store.claimGuest("guest-1", two.accountId), /linked/i);
    await assert.rejects(fixture.store.claimGuest("missing-guest", two.accountId), /guest/i);
    const firstPage = await fixture.store.guestIdsForAccount(one.accountId, 1);
    assert.deepEqual(firstPage.guestIds, ["guest-1"]);
    assert.ok(firstPage.nextCursor);
    assert.deepEqual(await fixture.store.guestIdsForAccount(one.accountId, 1, firstPage.nextCursor), { guestIds: ["guest-2"], nextCursor: null });
    await assert.rejects(fixture.store.guestIdsForAccount(two.accountId, 1, firstPage.nextCursor), /cursor/i);
    assert.deepEqual(await fixture.store.guestIdsForAccount(two.accountId, 5), { guestIds: [], nextCursor: null });
  });
}
