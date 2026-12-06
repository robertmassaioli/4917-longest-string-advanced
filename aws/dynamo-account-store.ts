import { createHash } from "node:crypto";
import { GetItemCommand, TransactWriteItemsCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import type { Account, AccountSession, AccountStore, ProviderIdentity } from "../shared/account.ts";
import { checkedNow, validateIdentity, validateTokenHash } from "../shared/account.ts";

export interface DynamoAccountTables { accounts: string; accountSessions: string; guestAccountClaims: string; guests: string; }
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
    if (new Set(Object.values(options.tables)).size !== 4) throw new RangeError("account, session, claim, and guest tables must be distinct");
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
        { Put: { TableName: this.#tables.guestAccountClaims, Item: { claimKey: s(`account:${accountId}`), guestId: s(guestId), accountId: s(accountId), claimedAtMs: n(now) },
          ConditionExpression: "attribute_not_exists(claimKey)" } },
      ] }));
      return "claimed";
    } catch (error) {
      const [guestClaim, accountClaim] = await Promise.all([this.#claim(`guest:${guestId}`), this.#claim(`account:${accountId}`)]);
      if (guestClaim?.accountId === accountId && accountClaim?.guestId === guestId) return "already-linked";
      if (conflict(error)) throw new RangeError("guest or account does not exist or is already linked", { cause: error });
      throw error;
    }
  }

  async guestForAccount(accountId: string): Promise<string | undefined> { return (await this.#claim(`account:${accountId}`))?.guestId; }
  async accountForGuest(guestId: string): Promise<string | undefined> { return (await this.#claim(`guest:${guestId}`))?.accountId; }
  async guestExists(guestId: string): Promise<boolean> {
    return !!(await this.#client.send(new GetItemCommand({ TableName: this.#tables.guests,
      Key: { guestId: s(guestId) }, ConsistentRead: true }))).Item;
  }

  async #claim(claimKey: string): Promise<{ guestId: string; accountId: string } | undefined> {
    const item = (await this.#client.send(new GetItemCommand({ TableName: this.#tables.guestAccountClaims,
      Key: { claimKey: s(claimKey) }, ConsistentRead: true }))).Item as Item | undefined;
    return item ? { guestId: string(item, "guestId")!, accountId: string(item, "accountId")! } : undefined;
  }
  async #getSession(tokenHash: string): Promise<AccountSession | undefined> {
    const item = (await this.#client.send(new GetItemCommand({ TableName: this.#tables.accountSessions,
      Key: { tokenHash: s(tokenHash) }, ConsistentRead: true }))).Item as Item | undefined;
    return item ? { accountId: string(item, "accountId")!, createdAt: iso(number(item, "createdAtMs")),
      expiresAt: iso(number(item, "expiresAtMs")), revokedAt: item.revokedAtMs !== undefined ? iso(number(item, "revokedAtMs")) : null } : undefined;
  }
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
