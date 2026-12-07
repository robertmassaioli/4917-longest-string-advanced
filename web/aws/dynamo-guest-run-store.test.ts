import assert from "node:assert/strict";
import test from "node:test";
import { GetItemCommand, TransactWriteItemsCommand } from "@aws-sdk/client-dynamodb";
import type { Campaign } from "../../coordinator/core/contracts.ts";
import { registerGuestRunContract } from "../../coordinator/testing/guest-run.contract.ts";
import { DynamoGuestRunStore, type DynamoGuestRunTables } from "./dynamo-guest-run-store.ts";

const tables: DynamoGuestRunTables = { guests: "guests-test", guestSessions: "sessions-test", campaigns: "campaigns-test", runs: "runs-test" };
type RawItem = Record<string, { S?: string; N?: string }>;
class FakeDynamo {
  items = new Map<string, RawItem>();
  transactions: TransactWriteItemsCommand[] = [];
  ambiguousAfterCommit = false;
  failNextTransaction?: (command: TransactWriteItemsCommand) => void;
  beforeTransaction?: (command: TransactWriteItemsCommand) => void;
  key(table: string, item: Record<string, any>): string {
    const keyName = ({ [tables.guests]: "guestId", [tables.guestSessions]: "tokenHash", [tables.campaigns]: "campaignId", [tables.runs]: "runId" } as Record<string, string>)[table];
    return `${table}\0${keyName}\0${item[keyName]?.S}`;
  }
  seed(table: string, item: RawItem): void { this.items.set(this.key(table, item), structuredClone(item)); }
  async send(command: unknown): Promise<any> {
    if (command instanceof GetItemCommand) {
      const item = this.items.get(this.key(command.input.TableName!, command.input.Key as any));
      return item ? { Item: structuredClone(item) } : {};
    }
    assert.ok(command instanceof TransactWriteItemsCommand);
    const transaction = command as TransactWriteItemsCommand;
    this.transactions.push(transaction);
    this.beforeTransaction?.(transaction);
    this.failNextTransaction?.(transaction);
    const next = new Map(this.items);
    for (const action of transaction.input.TransactItems ?? []) {
      if ("ConditionCheck" in action) {
        const check = action.ConditionCheck!;
        const key = this.key(check.TableName!, check.Key as any);
        const existing = next.get(key);
        if (!existing) throw Object.assign(new Error("condition failed"), { name: "TransactionCanceledException" });
        const names = check.ExpressionAttributeNames ?? {};
        const values = check.ExpressionAttributeValues ?? {};
        for (const [placeholder, attrName] of Object.entries(names)) {
          const wantedKey = Object.keys(values).find(valueKey => check.ConditionExpression?.includes(valueKey) &&
            check.ConditionExpression.indexOf(valueKey) > check.ConditionExpression.indexOf(placeholder));
          if (!wantedKey) continue;
          const actualValue = existing[attrName];
          const expectedValue = values[wantedKey] as any;
          if (!actualValue || (("S" in expectedValue && actualValue.S !== expectedValue.S) ||
              ("N" in expectedValue && actualValue.N !== expectedValue.N)))
            throw Object.assign(new Error("condition failed"), { name: "TransactionCanceledException" });
        }
      }
      if ("Put" in action) {
        const put = action.Put!;
        const key = this.key(put.TableName!, put.Item as any);
        if (next.has(key)) throw Object.assign(new Error("condition failed"), { name: "TransactionCanceledException" });
        next.set(key, structuredClone(put.Item as any));
      }
    }
    this.items = next;
    if (this.ambiguousAfterCommit) {
      this.ambiguousAfterCommit = false;
      throw Object.assign(new Error("response lost after commit"), { name: "TimeoutError" });
    }
    return {};
  }
}
const now = { value: 1_800_000_000_000 };
function campaignItem(campaign: Campaign): RawItem {
  return { campaignId: { S: campaign.campaignId }, length: { N: String(campaign.length) },
    semanticsRevision: { S: campaign.evaluator.semanticsRevision }, buildId: { S: campaign.evaluator.buildId } };
}
function fixture() {
  const client = new FakeDynamo();
  const store = new DynamoGuestRunStore({ client, tables, clock: () => now.value });
  return { client, store };
}

registerGuestRunContract("DynamoDB fake adapter", async () => {
  const { client, store } = fixture();
  return { port: store, ensureCampaign: campaign => { client.seed(tables.campaigns, campaignItem(campaign)); return campaign; },
    advanceClock: milliseconds => { now.value += milliseconds; }, close: () => {} };
});

test("guest creation stores only the SHA-256 token hash and atomically writes guest plus session", async () => {
  const { client, store } = fixture();
  const hash = "c".repeat(64);
  client.ambiguousAfterCommit = true;
  const session = await store.createGuestSession(hash, "guest-cookie");
  assert.equal(await store.guestForTokenHash(hash), "guest-cookie");
  assert.equal(session.guestId, "guest-cookie");
  assert.equal(client.items.has(`${tables.guestSessions}\0tokenHash\0${hash}`), true);
  assert.equal(client.items.get(`${tables.guestSessions}\0tokenHash\0${hash}`)!.tokenHash.S, hash);
  assert.equal(JSON.stringify([...client.items.values()]).includes("raw-session-token"), false);
  assert.equal(client.transactions.length, 1);
  assert.equal(client.items.size, 2);
});

test("run creation is atomic, reconciles lost responses, and creates no allocation records", async () => {
  const { client, store } = fixture();
  client.seed(tables.campaigns, campaignItem({ campaignId: "campaign-2", length: 2, evaluator: { semanticsRevision: "s1", buildId: "b1" } }));
  await store.createGuestSession("d".repeat(64), "guest-atomic");
  client.ambiguousAfterCommit = true;
  const run = await store.createRun({ runId: "run-atomic", guestId: "guest-atomic", campaignId: "campaign-2", candidateAllowance: "256" });
  assert.equal(run.state, "created");
  assert.equal(run.allocatedCandidates, "0");
  assert.equal(client.transactions.length, 2);
  const item = client.items.get(`${tables.runs}\0runId\0run-atomic`)!;
  assert.equal(item.state.S, "CREATED");
  assert.equal(item.expiresAtMs, undefined, "runs without deadlines omit expiresAtMs");
  assert.equal(item.outstandingUnits.S, "0");
  assert.equal(item.outstandingCandidates.S, "0");
  assert.equal(item.submittedCandidates.S, "0");
  assert.equal([...client.items.keys()].filter(key => key.startsWith(`${tables.runs}\0`)).length, 1);
});

test("getRun reports the durable lifecycle state after transitions", async () => {
  const { client, store } = fixture();
  client.seed(tables.campaigns, campaignItem({ campaignId: "campaign-state", length: 1, evaluator: { semanticsRevision: "s", buildId: "b" } }));
  await store.createGuestSession("f".repeat(64), "guest-state");
  await store.createRun({ runId: "run-state", guestId: "guest-state", campaignId: "campaign-state" });
  const item = client.items.get(`${tables.runs}\0runId\0run-state`)!;
  item.state = { S: "PAUSED" };
  assert.equal((await store.getRun("run-state"))?.state, "paused");
  item.state = { S: "STOPPED" };
  assert.equal((await store.getRun("run-state"))?.state, "stopped");
});

test("unknown and foreign guest ownership cannot be inferred from request fields", async () => {
  const { client, store } = fixture();
  client.seed(tables.campaigns, campaignItem({ campaignId: "campaign-x", length: 1, evaluator: { semanticsRevision: "s", buildId: "b" } }));
  await assert.rejects(() => store.createRun({ runId: "missing-guest-run", guestId: "missing", campaignId: "campaign-x", candidateAllowance: "1" }), /guest/i);
  assert.equal(await store.getRun("missing-guest-run"), undefined);
});

test("campaign configuration is pinned by an atomic condition check", async () => {
  const { client, store } = fixture();
  client.seed(tables.campaigns, campaignItem({ campaignId: "campaign-race", length: 2, evaluator: { semanticsRevision: "s1", buildId: "b1" } }));
  await store.createGuestSession("e".repeat(64), "guest-race");
  client.beforeTransaction = transaction => {
    if (!transaction.input.TransactItems?.some(action => "ConditionCheck" in action && action.ConditionCheck?.TableName === tables.campaigns)) return;
    client.beforeTransaction = undefined;
    client.items.get(client.key(tables.campaigns, { campaignId: { S: "campaign-race" } }))!.buildId = { S: "b2" };
  };
  await assert.rejects(async () => await store.createRun({ runId: "run-race", guestId: "guest-race", campaignId: "campaign-race", candidateAllowance: "4" }), /guest does not exist or run ID already exists|temporarily/i);
  assert.equal(await store.getRun("run-race"), undefined);
});

test("campaign evaluator identity is required before creating a run", async () => {
  const { client, store } = fixture();
  client.seed(tables.campaigns, { campaignId: { S: "campaign-unpinned" }, length: { N: "1" } });
  await store.createGuestSession("f".repeat(64), "guest-unpinned");
  await assert.rejects(async () => await store.createRun({ runId: "run-unpinned", guestId: "guest-unpinned",
    campaignId: "campaign-unpinned", candidateAllowance: "1" }), /evaluator identity/i);
  assert.equal(await store.getRun("run-unpinned"), undefined);
  assert.equal(client.transactions.length, 1, "only the preceding guest session transaction is committed");
});
