import { createHash } from "node:crypto";
import { GetItemCommand, PutItemCommand, QueryCommand, TransactWriteItemsCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import type { Account, AccountSession, AccountStore, GuestMembershipPage, OAuthLoginAttempt, OAuthLoginAttemptBinding, ProviderIdentity } from "../../shared/account.ts";
import { checkedNow, validateIdentity, validateTokenHash } from "../../shared/account.ts";

export interface DynamoAccountTables { accounts: string; accountSessions: string; guestAccountClaims: string; guests: string; oauthLoginAttempts?: string; betterAuthAccountMappings?: string; contributionIdentityLinks: string; contributionSnapshots: string; }
export interface DynamoAccountStoreOptions { client: { send(command: unknown): Promise<any> }; tables: DynamoAccountTables; clock?: () => number; }
type Item = Record<string, { S?: string; N?: string }>;
const s = (S: string) => ({ S });
const n = (N: number) => ({ N: String(N) });
const string = (item: Item | undefined, key: string) => item?.[key]?.S;
const number = (item: Item | undefined, key: string) => Number(item?.[key]?.N);
const conflict = (error: unknown) => ["TransactionCanceledException", "ConditionalCheckFailedException", "TransactionConflictException"].includes(String((error as any)?.name ?? ""));

/** DynamoDB adapter: provider composite identity is hashed for a bounded stable partition key. */
export class DynamoAccountStore implements AccountStore {
  readonly #client: DynamoAccountStoreOptions["client"];
  readonly #tables: DynamoAccountTables;
  readonly #clock: () => number;
  constructor(options: DynamoAccountStoreOptions) {
    const tableNames = Object.values(options.tables).filter((value): value is string => typeof value === "string");
    if (new Set(tableNames).size !== tableNames.length || tableNames.length < 6 || tableNames.length > 8) throw new RangeError("account, session, claim, guest, contribution projection, and optional auth mapping tables must be distinct");
    this.#client = options.client; this.#tables = options.tables; this.#clock = options.clock ?? Date.now;
  }

  async accountForProvider(identity: ProviderIdentity): Promise<Account | undefined> {
    validateIdentity(identity);
    const item = (await this.#client.send(new GetItemCommand({ TableName: this.#tables.accounts,
      Key: { providerKey: s(providerKey(identity)) }, ConsistentRead: true }))).Item as Item | undefined;
    if (!item) return undefined;
    if (string(item, "provider") !== identity.provider || string(item, "issuer") !== identity.issuer || string(item, "subject") !== identity.subject)
      throw new Error("provider identity key collision or corrupted account record");
    return account(item);
  }

  async createAccount(identity: ProviderIdentity, accountId: string): Promise<Account> {
    validateIdentity(identity); required(accountId, "accountId");
    const now = checkedNow(this.#clock());
    const item = { providerKey: s(providerKey(identity)), accountId: s(accountId), provider: s(identity.provider), issuer: s(identity.issuer),
      subject: s(identity.subject), createdAtMs: n(now) };
    try {
      await this.#client.send(new TransactWriteItemsCommand({ TransactItems: [
        { Put: { TableName: this.#tables.accounts, Item: item, ConditionExpression: "attribute_not_exists(providerKey)" } },
        { Put: { TableName: this.#tables.accounts, Item: { providerKey: s(`account:${accountId}`), accountId: s(accountId),
          recordKind: s("account-id-reservation"), createdAtMs: n(now) }, ConditionExpression: "attribute_not_exists(providerKey)" } },
      ] }));
    } catch (error) {
      const raced = await this.accountForProvider(identity);
      if (raced) return raced;
      throw error;
    }
    return account(item);
  }

  async ensureBetterAuthAccount(userId: string, accountId: string): Promise<string> {
    required(userId, "userId"); required(accountId, "accountId");
    const table = this.#betterAuthMappingsTable();
    const existing = await this.accountForBetterAuthUser(userId);
    if (existing) return existing;
    const now = checkedNow(this.#clock());
    try {
      await this.#client.send(new TransactWriteItemsCommand({ TransactItems: [
        { Put: { TableName: this.#tables.accounts, Item: { providerKey: s(`account:${accountId}`), accountId: s(accountId),
          recordKind: s("account-id-reservation"), createdAtMs: n(now) }, ConditionExpression: "attribute_not_exists(providerKey)" } },
        { Put: { TableName: table, Item: { betterAuthUserId: s(userId), accountId: s(accountId), createdAtMs: n(now) },
          ConditionExpression: "attribute_not_exists(betterAuthUserId)" } },
      ] }));
      return accountId;
    } catch (error) {
      const raced = await this.accountForBetterAuthUser(userId);
      if (raced) return raced;
      if (conflict(error)) throw new RangeError("application account ID or Better Auth user mapping already exists", { cause: error });
      throw error;
    }
  }

  async accountForBetterAuthUser(userId: string): Promise<string | undefined> {
    required(userId, "userId");
    const table = this.#betterAuthMappingsTable();
    const item = (await this.#client.send(new GetItemCommand({ TableName: table,
      Key: { betterAuthUserId: s(userId) }, ConsistentRead: true }))).Item as Item | undefined;
    return string(item, "accountId");
  }

  async createAccountSession(tokenHash: string, accountId: string, expiresAtMs: number): Promise<AccountSession> {
    validateTokenHash(tokenHash); required(accountId, "accountId"); checkedNow(expiresAtMs);
    const now = checkedNow(this.#clock());
    if (expiresAtMs <= now) throw new RangeError("session expiry must be in the future");
    const item = { tokenHash: s(tokenHash), accountId: s(accountId), createdAtMs: n(now), expiresAtMs: n(expiresAtMs) };
    try {
      await this.#client.send(new TransactWriteItemsCommand({ TransactItems: [
        { ConditionCheck: { TableName: this.#tables.accounts, Key: { providerKey: s(`account:${accountId}`) },
          ConditionExpression: "accountId = :accountId", ExpressionAttributeValues: { ":accountId": s(accountId) } } },
        { Put: { TableName: this.#tables.accountSessions, Item: item, ConditionExpression: "attribute_not_exists(tokenHash)" } },
      ] }));
    } catch (error) {
      const prior = await this.#getSession(tokenHash);
      if (prior && prior.accountId === accountId && prior.expiresAt === iso(expiresAtMs)) return prior;
      if (conflict(error)) throw new RangeError("account does not exist or session token hash already exists with conflicting identity", { cause: error });
      throw error;
    }
    return { accountId, createdAt: iso(now), expiresAt: iso(expiresAtMs), revokedAt: null };
  }

  async accountForSessionHash(tokenHash: string, nowMs: number): Promise<string | undefined> {
    if (!/^[a-f0-9]{64}$/.test(tokenHash)) return undefined;
    checkedNow(nowMs);
    const item = (await this.#client.send(new GetItemCommand({ TableName: this.#tables.accountSessions,
      Key: { tokenHash: s(tokenHash) }, ConsistentRead: true }))).Item as Item | undefined;
    const expiresAtMs = item?.expiresAtMs?.N;
    const accountId = string(item, "accountId");
    if (!item || item.revokedAtMs !== undefined || !accountId || !expiresAtMs || !/^(0|[1-9][0-9]*)$/.test(expiresAtMs)) return undefined;
    const expiry = Number(expiresAtMs);
    if (!Number.isSafeInteger(expiry) || expiry <= nowMs) return undefined;
    return accountId;
  }

  async revokeAccountSession(tokenHash: string, nowMs: number): Promise<boolean> {
    validateTokenHash(tokenHash); checkedNow(nowMs);
    try {
      await this.#client.send(new UpdateItemCommand({ TableName: this.#tables.accountSessions, Key: { tokenHash: s(tokenHash) },
        UpdateExpression: "SET revokedAtMs = if_not_exists(revokedAtMs, :now)",
        ConditionExpression: "attribute_exists(tokenHash)", ExpressionAttributeValues: { ":now": n(nowMs) } }));
      return true;
    } catch (error) {
      if (conflict(error)) return false;
      throw error;
    }
  }

  async claimGuest(guestId: string, accountId: string): Promise<"claimed" | "already-linked"> {
    required(guestId, "guestId"); required(accountId, "accountId");
    const now = checkedNow(this.#clock());
    try {
      await this.#client.send(new TransactWriteItemsCommand({ TransactItems: [
        { ConditionCheck: { TableName: this.#tables.guests, Key: { guestId: s(guestId) }, ConditionExpression: "attribute_exists(guestId)" } },
        { ConditionCheck: { TableName: this.#tables.accounts, Key: { providerKey: s(`account:${accountId}`) },
          ConditionExpression: "accountId = :accountId", ExpressionAttributeValues: { ":accountId": s(accountId) } } },
        { Put: { TableName: this.#tables.guestAccountClaims, Item: { claimKey: s(`guest:${guestId}`), guestId: s(guestId), accountId: s(accountId), claimedAtMs: n(now) },
          ConditionExpression: "attribute_not_exists(claimKey)" } },
        { Put: { TableName: this.#tables.contributionIdentityLinks,
          Item: { identityKey: s(`guest:${guestId}`), identityKind: s("guest"), accountId: s(accountId) },
          ConditionExpression: "attribute_not_exists(identityKey)" } },
        { Update: { TableName: this.#tables.contributionSnapshots, Key: { snapshotKey: s("version") },
          UpdateExpression: "ADD version :one", ExpressionAttributeValues: { ":one": n(1) } } },
        { Delete: { TableName: this.#tables.contributionSnapshots, Key: { snapshotKey: s("public") } } },
      ] }));
      return "claimed";
    } catch (error) {
      const prior = await this.#claim(guestId);
      if (prior?.accountId === accountId) {
        const identityKey = `guest:${guestId}`;
        const linked = (await this.#client.send(new GetItemCommand({ TableName: this.#tables.contributionIdentityLinks,
          Key: { identityKey: s(identityKey) }, ConsistentRead: true }))).Item as Item | undefined;
        if (string(linked, "accountId") === accountId) return "already-linked";
        if (linked) throw new RangeError("guest contribution identity points at a different account");
        try { await this.#client.send(new PutItemCommand({ TableName: this.#tables.contributionIdentityLinks,
          Item: { identityKey: s(identityKey), identityKind: s("guest"), accountId: s(accountId) }, ConditionExpression: "attribute_not_exists(identityKey)" })); }
        catch (repairError) {
          if (!conflict(repairError)) throw repairError;
          const raced = (await this.#client.send(new GetItemCommand({ TableName: this.#tables.contributionIdentityLinks,
            Key: { identityKey: s(identityKey) }, ConsistentRead: true }))).Item as Item | undefined;
          if (string(raced, "accountId") !== accountId) throw new RangeError("guest contribution identity points at a different account", { cause: repairError });
        }
        return "already-linked";
      }
      if (conflict(error)) throw new RangeError("guest or account does not exist or is already linked", { cause: error });
      throw error;
    }
  }

  async guestIdsForAccount(accountId: string, limit: number, cursor?: string): Promise<GuestMembershipPage> {
    required(accountId, "accountId");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError("membership page limit must be between 1 and 100");
    const exclusiveStartKey = cursor === undefined ? undefined : decodeMembershipCursor(cursor, accountId);
    const response = await this.#client.send(new QueryCommand({ TableName: this.#tables.guestAccountClaims, IndexName: "by-account",
      KeyConditionExpression: "accountId = :accountId AND begins_with(claimKey, :guestPrefix)",
      ExpressionAttributeValues: { ":accountId": s(accountId), ":guestPrefix": s("guest:") },
      Limit: limit + 1, ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}) }));
    const rows = ((response.Items ?? []) as Item[]).map(item => {
      const claimKey = string(item, "claimKey");
      if (!claimKey || string(item, "accountId") !== accountId || !claimKey.startsWith("guest:") || claimKey.length === 6)
        throw new Error("stored guest membership is invalid");
      return { guestId: claimKey.slice(6), claimKey };
    });
    const hasMore = rows.length > limit;
    const guestIds = rows.slice(0, limit).map(row => row.guestId);
    const last = rows[Math.min(limit, rows.length) - 1];
    const nextKey = hasMore && last ? { claimKey: s(last.claimKey), accountId: s(accountId) } : undefined;
    return { guestIds, nextCursor: nextKey ? encodeMembershipCursor(accountId, nextKey) : null };
  }
  async accountForGuest(guestId: string): Promise<string | undefined> { return (await this.#claim(guestId))?.accountId; }
  async guestExists(guestId: string): Promise<boolean> {
    return !!(await this.#client.send(new GetItemCommand({ TableName: this.#tables.guests,
      Key: { guestId: s(guestId) }, ConsistentRead: true }))).Item;
  }

  async createOAuthLoginAttempt(attempt: OAuthLoginAttempt): Promise<void> {
    const table = this.#oauthTable(); validateOAuthAttempt(attempt);
    const item: Item = { stateHash: s(attempt.stateHash), provider: s(attempt.provider), expectedOrigin: s(attempt.expectedOrigin),
      codeVerifier: s(attempt.codeVerifier), expiresAtMs: n(attempt.expiresAtMs), ttlEpochSeconds: n(Math.ceil(attempt.expiresAtMs / 1000)) };
    if (attempt.guestId !== null) item.guestId = s(attempt.guestId);
    if (attempt.guestSessionTokenHash !== null) item.guestSessionTokenHash = s(attempt.guestSessionTokenHash);
    if (attempt.nonce !== null) item.nonce = s(attempt.nonce);
    await this.#client.send(new TransactWriteItemsCommand({ TransactItems: [{ Put: { TableName: table, Item: item,
      ConditionExpression: "attribute_not_exists(stateHash)" } }] }));
  }

  async consumeOAuthLoginAttempt(binding: OAuthLoginAttemptBinding): Promise<OAuthLoginAttempt | undefined> {
    const table = this.#oauthTable(); validateOAuthBinding(binding);
    const expressions = ["expiresAtMs > :now", "expectedOrigin = :origin", "provider = :provider", "attribute_not_exists(consumedAtMs)"];
    const values: Item = { ":now": n(binding.nowMs), ":origin": s(binding.expectedOrigin), ":provider": s(binding.provider) };
    if (binding.guestId === null) expressions.push("attribute_not_exists(guestId)");
    else { expressions.push("guestId = :guestId"); values[":guestId"] = s(binding.guestId); }
    if (binding.guestSessionTokenHash === null) expressions.push("attribute_not_exists(guestSessionTokenHash)");
    else { expressions.push("guestSessionTokenHash = :guestHash"); values[":guestHash"] = s(binding.guestSessionTokenHash); }
    try {
      const response = await this.#client.send(new UpdateItemCommand({ TableName: table, Key: { stateHash: s(binding.stateHash) },
        UpdateExpression: "SET consumedAtMs = :now", ConditionExpression: expressions.join(" AND "),
        ExpressionAttributeValues: values, ReturnValues: "ALL_NEW" }));
      return response.Attributes ? oauthAttempt(response.Attributes as Item) : undefined;
    } catch (error) {
      if (conflict(error)) return undefined;
      throw error;
    }
  }

  async #claim(guestId: string): Promise<{ guestId: string; accountId: string } | undefined> {
    const item = (await this.#client.send(new GetItemCommand({ TableName: this.#tables.guestAccountClaims,
      Key: { claimKey: s(`guest:${guestId}`) }, ConsistentRead: true }))).Item as Item | undefined;
    return item ? { guestId: string(item, "guestId")!, accountId: string(item, "accountId")! } : undefined;
  }
  async #getSession(tokenHash: string): Promise<AccountSession | undefined> {
    const item = (await this.#client.send(new GetItemCommand({ TableName: this.#tables.accountSessions,
      Key: { tokenHash: s(tokenHash) }, ConsistentRead: true }))).Item as Item | undefined;
    return item ? { accountId: string(item, "accountId")!, createdAt: iso(number(item, "createdAtMs")),
      expiresAt: iso(number(item, "expiresAtMs")), revokedAt: item.revokedAtMs !== undefined ? iso(number(item, "revokedAtMs")) : null } : undefined;
  }
  #oauthTable(): string {
    if (!this.#tables.oauthLoginAttempts) throw new Error("OAuth login attempt storage is not configured");
    return this.#tables.oauthLoginAttempts;
  }
  #betterAuthMappingsTable(): string {
    if (!this.#tables.betterAuthAccountMappings) throw new Error("Better Auth account mapping storage is not configured");
    return this.#tables.betterAuthAccountMappings;
  }
}

function validateOAuthAttempt(attempt: OAuthLoginAttempt): void {
  validateOAuthBinding({ stateHash: attempt.stateHash, provider: attempt.provider, expectedOrigin: attempt.expectedOrigin, guestId: attempt.guestId,
    guestSessionTokenHash: attempt.guestSessionTokenHash, nowMs: 0 });
  if (!(attempt.provider === "google" || attempt.provider === "github") || typeof attempt.codeVerifier !== "string" ||
      attempt.codeVerifier.length < 43 || attempt.codeVerifier.length > 128 ||
      (attempt.provider === "google" ? typeof attempt.nonce !== "string" || attempt.nonce.length < 16 : attempt.nonce !== null) ||
      !Number.isSafeInteger(attempt.expiresAtMs) || attempt.expiresAtMs <= 0 || attempt.consumedAtMs !== null)
    throw new TypeError("OAuth login attempt is invalid");
}
function validateOAuthBinding(binding: OAuthLoginAttemptBinding): void {
  if (!/^[a-f0-9]{64}$/.test(binding.stateHash)) throw new TypeError("stateHash must be lowercase SHA-256 hex");
  if (!(binding.provider === "google" || binding.provider === "github")) throw new TypeError("OAuth provider is invalid");
  let origin: URL;
  try { origin = new URL(binding.expectedOrigin); } catch { throw new TypeError("expectedOrigin must be an origin"); }
  if (origin.origin !== binding.expectedOrigin || !["https:", "http:"].includes(origin.protocol)) throw new TypeError("expectedOrigin must be a canonical HTTP origin");
  if ((binding.guestId === null) !== (binding.guestSessionTokenHash === null)) throw new TypeError("guest session binding is incomplete");
  if (binding.guestId !== null) required(binding.guestId, "guestId");
  if (binding.guestSessionTokenHash !== null && !/^[a-f0-9]{64}$/.test(binding.guestSessionTokenHash)) throw new TypeError("guestSessionTokenHash is invalid");
  checkedNow(binding.nowMs);
}
function oauthAttempt(item: Item): OAuthLoginAttempt {
  const stateHash = string(item, "stateHash"), provider = string(item, "provider");
  const expiresAtMs = item.expiresAtMs?.N, consumedAtMs = item.consumedAtMs?.N;
  if (!stateHash || (provider !== "google" && provider !== "github") || !string(item, "expectedOrigin") || !string(item, "codeVerifier") ||
      !expiresAtMs || !/^(0|[1-9][0-9]*)$/.test(expiresAtMs) || (consumedAtMs !== undefined && !/^(0|[1-9][0-9]*)$/.test(consumedAtMs)))
    throw new Error("stored OAuth attempt is invalid");
  return { stateHash, provider, expectedOrigin: string(item, "expectedOrigin")!, guestId: string(item, "guestId") ?? null,
    guestSessionTokenHash: string(item, "guestSessionTokenHash") ?? null, codeVerifier: string(item, "codeVerifier")!, nonce: string(item, "nonce") ?? null,
    expiresAtMs: Number(expiresAtMs), consumedAtMs: consumedAtMs === undefined ? null : Number(consumedAtMs) };
}

function encodeMembershipCursor(accountId: string, lastEvaluatedKey: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify({ version: 1, accountId, lastEvaluatedKey }), "utf8").toString("base64url");
}
function decodeMembershipCursor(cursor: string, accountId: string): Record<string, any> {
  let value: any;
  try { value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")); } catch { throw new TypeError("invalid membership cursor"); }
  const key = value?.lastEvaluatedKey;
  if (value?.version !== 1 || value.accountId !== accountId || key?.accountId?.S !== accountId ||
      typeof key?.claimKey?.S !== "string" || !key.claimKey.S.startsWith("guest:") || key.claimKey.S.length === 6)
    throw new TypeError("membership cursor does not match account");
  return key;
}

function providerKey(identity: ProviderIdentity): string {
  return createHash("sha256").update(JSON.stringify([identity.provider, identity.issuer, identity.subject])).digest("hex");
}
function account(item: Item): Account {
  return { accountId: string(item, "accountId")!, identity: { provider: string(item, "provider") as ProviderIdentity["provider"],
    issuer: string(item, "issuer")!, subject: string(item, "subject")! }, createdAt: iso(number(item, "createdAtMs")) };
}
function iso(value: number): string { return new Date(checkedNow(value)).toISOString(); }
function required(value: string, name: string): void {
  if (typeof value !== "string" || !value || value.length > 2048) throw new TypeError(`${name} must be a non-empty bounded string`);
}
