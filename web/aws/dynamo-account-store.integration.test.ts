import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient, GetItemCommand, PutItemCommand, waitUntilTableExists } from "@aws-sdk/client-dynamodb";
import { AccountService } from "../../shared/account.ts";
import { DynamoAccountStore, type DynamoAccountTables } from "./dynamo-account-store.ts";

const endpoint = process.env.DYNAMODB_LOCAL_ENDPOINT;
if (endpoint && !new Set(["127.0.0.1", "localhost", "::1"]).has(new URL(endpoint).hostname))
  throw new Error("DYNAMODB_LOCAL_ENDPOINT must resolve to loopback");

test("DynamoDB Local account adapter persists provider identity, revocation and transactional guest claims", { skip: !endpoint }, async () => {
  const client = new DynamoDBClient({ endpoint, region: "us-east-1", credentials: { accessKeyId: "local", secretAccessKey: "local" } });
  const suffix = `account-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const tables: DynamoAccountTables = { accounts: `${suffix}-accounts`, accountSessions: `${suffix}-sessions`,
    guestAccountClaims: `${suffix}-claims`, guests: `${suffix}-guests`, oauthLoginAttempts: `${suffix}-oauth-attempts`,
    contributionIdentityLinks: `${suffix}-contribution-links`, contributionSnapshots: `${suffix}-snapshots` };
  const schemas = [
    { TableName: tables.accounts, key: "providerKey" }, { TableName: tables.accountSessions, key: "tokenHash" },
    { TableName: tables.guests, key: "guestId" }, { TableName: tables.oauthLoginAttempts, key: "stateHash" },
    { TableName: tables.contributionIdentityLinks, key: "identityKey" },
    { TableName: tables.contributionSnapshots, key: "snapshotKey" },
  ] as const;
  try {
    await Promise.all(schemas.map(({ TableName, key }) => client.send(new CreateTableCommand({ TableName,
      BillingMode: "PAY_PER_REQUEST", AttributeDefinitions: [{ AttributeName: key, AttributeType: "S" }],
      KeySchema: [{ AttributeName: key, KeyType: "HASH" }] }))));
    await client.send(new CreateTableCommand({ TableName: tables.guestAccountClaims, BillingMode: "PAY_PER_REQUEST",
      AttributeDefinitions: [{ AttributeName: "claimKey", AttributeType: "S" }, { AttributeName: "accountId", AttributeType: "S" }],
      KeySchema: [{ AttributeName: "claimKey", KeyType: "HASH" }],
      GlobalSecondaryIndexes: [{ IndexName: "by-account", KeySchema: [{ AttributeName: "accountId", KeyType: "HASH" },
        { AttributeName: "claimKey", KeyType: "RANGE" }], Projection: { ProjectionType: "KEYS_ONLY" } }] }));
    const tableNames = [...schemas.map(schema => schema.TableName), tables.guestAccountClaims];
    await Promise.all(tableNames.map(TableName => waitUntilTableExists({ client, maxWaitTime: 30 }, { TableName })));
    await Promise.all(["guest-a", "guest-b", "guest-c", "guest-d"].map(guestId => client.send(new PutItemCommand({ TableName: tables.guests, Item: { guestId: { S: guestId } } }))));
    let tick = 1_800_000_000_000;
    const store = new DynamoAccountStore({ client, tables, clock: () => tick });
    const service = new AccountService(store, { idFactory: (() => { let id = 0; return () => `account-${++id}`; })(), clock: () => tick });
    const identity = { provider: "google" as const, issuer: "https://accounts.google.com", subject: "immutable-subject" };
    const first = await service.signIn(identity);
    assert.equal((await service.signIn(identity)).accountId, first.accountId, "provider retry resolves the same account");
    assert.notEqual((await service.signIn({ ...identity, subject: "different-subject" })).accountId, first.accountId);
    const tokenHash = "c".repeat(64);
    await service.createSession(tokenHash, first.accountId, 60_000);
    assert.equal(await service.accountForSession(tokenHash), first.accountId);
    assert.equal(await service.revokeSession(tokenHash), true);
    assert.equal(await service.accountForSession(tokenHash), undefined);
    const linked = await service.signIn({ ...identity, subject: "linked-subject" });
    assert.equal(await service.claimCurrentGuest("guest-a", linked.accountId), "claimed");
    const contributionLink = await client.send(new GetItemCommand({ TableName: tables.contributionIdentityLinks,
      Key: { identityKey: { S: "guest:guest-a" } }, ConsistentRead: true }));
    assert.equal(contributionLink.Item?.accountId?.S, linked.accountId, "claim and contribution ownership projection are atomic");
    assert.equal(await service.claimCurrentGuest("guest-a", linked.accountId), "already-linked", "lost response retry is idempotent");
    assert.equal(await service.canReadGuestHistory({ kind: "account", accountId: linked.accountId }, "guest-a"), true);
    assert.equal(await service.canReadGuestHistory({ kind: "account", accountId: linked.accountId }, "guest-b"), false);
    assert.equal(await service.canReadGuestHistory({ kind: "guest", guestId: "guest-a" }, "guest-a"), true);
    assert.equal(await service.canReadGuestHistory({ kind: "guest", guestId: "guest-a" }, "guest-b"), false);
    await assert.rejects(service.claimCurrentGuest("guest-a", first.accountId), /linked/i);
    assert.equal(await service.claimCurrentGuest("guest-b", linked.accountId), "claimed", "same account claims another device guest");
    assert.equal(await service.claimCurrentGuest("guest-c", linked.accountId), "claimed");
    const competingClaims = await Promise.allSettled([
      service.claimCurrentGuest("guest-d", linked.accountId), service.claimCurrentGuest("guest-d", first.accountId),
    ]);
    assert.equal(competingClaims.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(competingClaims.filter(result => result.status === "rejected").length, 1);
    const guestDAccount = await store.accountForGuest("guest-d");
    assert.ok(guestDAccount === linked.accountId || guestDAccount === first.accountId);
    const firstMembershipPage = await service.guestMemberships(linked.accountId, { limit: 1 });
    assert.deepEqual(firstMembershipPage.guestIds, ["guest-a"]);
    assert.ok(firstMembershipPage.nextCursor);
    const secondMembershipPage = await service.guestMemberships(linked.accountId, { limit: 1, cursor: firstMembershipPage.nextCursor });
    assert.deepEqual(secondMembershipPage.guestIds, ["guest-b"]);
    assert.ok(secondMembershipPage.nextCursor);
    const thirdMembershipPage = await service.guestMemberships(linked.accountId, { limit: 1, cursor: secondMembershipPage.nextCursor });
    assert.deepEqual(thirdMembershipPage.guestIds, ["guest-c"]);
    const linkedGuestD = guestDAccount === linked.accountId;
    assert.equal(Boolean(thirdMembershipPage.nextCursor), linkedGuestD);
    if (linkedGuestD) assert.deepEqual(await service.guestMemberships(linked.accountId, {
      limit: 1, cursor: thirdMembershipPage.nextCursor,
    }), { guestIds: ["guest-d"], nextCursor: null });
    assert.equal(await store.accountForGuest("guest-b"), linked.accountId);
    const stateHash = createHash("sha256").update("dynamodb-state").digest("hex");
    const guestSessionTokenHash = createHash("sha256").update("dynamodb-guest-session").digest("hex");
    const attempt = { stateHash, provider: "google" as const, expectedOrigin: "https://example.test", guestId: "guest-a",
      guestSessionTokenHash, codeVerifier: "v".repeat(64), nonce: "n".repeat(32), expiresAtMs: tick + 60_000, consumedAtMs: null };
    await store.createOAuthLoginAttempt(attempt);
    const wrongProvider = await store.consumeOAuthLoginAttempt({ stateHash, provider: "github", expectedOrigin: attempt.expectedOrigin,
      guestId: attempt.guestId, guestSessionTokenHash, nowMs: tick });
    assert.equal(wrongProvider, undefined, "wrong callback route cannot consume the attempt");
    const binding = { stateHash, provider: "google" as const, expectedOrigin: attempt.expectedOrigin, guestId: attempt.guestId,
      guestSessionTokenHash, nowMs: tick };
    const consumedAttempts = await Promise.all([store.consumeOAuthLoginAttempt(binding), store.consumeOAuthLoginAttempt(binding)]);
    assert.equal(consumedAttempts.filter(Boolean).length, 1, "conditional update consumes the state once");
  } finally {
    await Promise.all([...schemas.map(schema => schema.TableName), tables.guestAccountClaims].map(async TableName => {
      try { await client.send(new DeleteTableCommand({ TableName })); } catch (error) {
        if ((error as { name?: string }).name !== "ResourceNotFoundException") throw error;
      }
    }));
    client.destroy();
  }
});
