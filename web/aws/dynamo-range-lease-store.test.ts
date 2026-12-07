import assert from "node:assert/strict";
import test from "node:test";
import { GetItemCommand, PutItemCommand, QueryCommand, TransactWriteItemsCommand } from "@aws-sdk/client-dynamodb";
import { DynamoRangeLeaseStore, type DynamoRangeLeaseTables } from "./dynamo-range-lease-store.ts";
import { registerGuestLeaseContract } from "../../coordinator/testing/guest-lease.contract.ts";

const tables: DynamoRangeLeaseTables = { campaigns: "c", runs: "r", allocationShards: "a", readyIntervals: "i", jobs: "j", leaseRequests: "q", outbox: "o" };
type Item = Record<string, { S?: string; N?: string; BOOL?: boolean }>;
const keyFields: Record<string, string[]> = { c: ["campaignId"], r: ["runId"], a: ["shardId"], i: ["campaignShard", "readyKey"], j: ["jobId"], q: ["requestKey"], o: ["outboxId"] };
function key(table: string, item: Item): string { return `${table}\0${keyFields[table].map(field => item[field]?.S ?? item[field]?.N).join("\0")}`; }
function fail(): never { throw Object.assign(new Error("condition failed"), { name: "TransactionCanceledException" }); }
function valueEquals(item: Item, attrName: string, expected: any): boolean {
  return Boolean(item[attrName]) && item[attrName]!.S === expected?.S && item[attrName]!.N === expected?.N;
}
function equalityPairs(expression: string, names: Record<string, string>, values: Record<string, any>): Array<[string, any]> {
  const pairs: Array<[string, any]> = [];
  for (const [alias, name] of Object.entries(names)) {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const valueAlias = new RegExp(`${escaped}\\s*=\\s*(:[A-Za-z0-9]+)`).exec(expression)?.[1];
    if (valueAlias) pairs.push([name, values[valueAlias]]);
  }
  return pairs;
}

class FakeDynamo {
  items = new Map<string, Item>();
  transactions: TransactWriteItemsCommand[] = [];
  loseNextResponse = false;
  beforeTransaction?: (tx: TransactWriteItemsCommand) => void;
  seed(table: string, item: Item) { this.items.set(key(table, item), structuredClone(item)); }
  async send(command: unknown): Promise<any> {
    if (command instanceof GetItemCommand) {
      const k = key(command.input.TableName!, command.input.Key as Item), item = this.items.get(k);
      return item ? { Item: structuredClone(item) } : {};
    }
    if (command instanceof PutItemCommand) {
      const table = command.input.TableName!, item = command.input.Item as Item, k = key(table, item);
      if (command.input.ConditionExpression && this.items.has(k)) fail();
      this.items.set(k, structuredClone(item)); return {};
    }
    if (command instanceof QueryCommand) {
      const shard = command.input.ExpressionAttributeValues?.[":campaignShard"] as { S: string };
      const matches = [...this.items.entries()].filter(([k, item]) => k.startsWith(`${command.input.TableName}\0`) && item.campaignShard?.S === shard.S)
        .map(([, item]) => item).sort((a, b) => (a.readyKey?.S ?? "").localeCompare(b.readyKey?.S ?? ""));
      return { Items: matches.slice(0, command.input.Limit ?? matches.length).map(item => structuredClone(item)) };
    }
    assert.ok(command instanceof TransactWriteItemsCommand);
    const tx = command as TransactWriteItemsCommand; this.transactions.push(tx);
    this.beforeTransaction?.(tx);
    const next = new Map(this.items);
    for (const action of tx.input.TransactItems ?? []) {
      if ("ConditionCheck" in action) {
        const c = action.ConditionCheck!, item = next.get(key(c.TableName!, c.Key as Item));
        if (!item) fail();
        for (const [name, wanted] of equalityPairs(c.ConditionExpression ?? "", c.ExpressionAttributeNames ?? {}, c.ExpressionAttributeValues ?? {}))
          if (!valueEquals(item, name, wanted)) fail();
      } else if ("Put" in action) {
        const p = action.Put!, item = p.Item as Item, k = key(p.TableName!, item);
        if (p.ConditionExpression?.includes("attribute_not_exists") && next.has(k)) fail();
        next.set(k, structuredClone(item));
      } else if ("Delete" in action) {
        const d = action.Delete!, k = key(d.TableName!, d.Key as Item), item = next.get(k);
        if (!item) fail();
        for (const [name, wanted] of equalityPairs(d.ConditionExpression ?? "", d.ExpressionAttributeNames ?? {}, d.ExpressionAttributeValues ?? {}))
          if (!valueEquals(item, name, wanted)) fail();
        next.delete(k);
      } else if ("Update" in action) {
        const u = action.Update!, k = key(u.TableName!, u.Key as Item), item = structuredClone(next.get(k));
        if (!item) fail();
        const names = u.ExpressionAttributeNames ?? {}, values = u.ExpressionAttributeValues ?? {};
        const condition = u.ConditionExpression ?? "";
        const pairs = equalityPairs(condition, names, values);
        for (const [name, wanted] of pairs) {
          if (u.TableName === tables.runs && name === "state") continue;
          if (!valueEquals(item, name, wanted)) fail();
        }
        if (u.TableName === tables.runs) {
          const val = (name: string) => values[name] as any;
          const owner = val(":ownerId"), created = val(":created"), active = val(":active"), nowValue = val(":now");
          const expiry = item.expiresAtMs?.N;
          if (!valueEquals(item, "ownerId", owner) || ![created.S, active.S].includes(item.state?.S) ||
              (expiry !== undefined && Number(expiry) <= Number(nowValue.N))) fail();
        }
        const setters = u.UpdateExpression?.replace(/^SET\s+/, "").split(/,\s*/) ?? [];
        for (const setter of setters) {
          const [left, right] = setter.split(/\s*=\s*/);
          const attrName = names[left] ?? left, value = values[right];
          if (value) item[attrName] = structuredClone(value as any);
        }
        next.set(k, item);
      }
    }
    this.items = next;
    if (this.loseNextResponse) { this.loseNextResponse = false; throw Object.assign(new Error("lost response"), { name: "TimeoutError" }); }
    return {};
  }
  get(table: string, fields: Record<string, string>): Item | undefined {
    return this.items.get(key(table, Object.fromEntries(Object.entries(fields).map(([field, value]) => [field, { S: value }]))));
  }
}

function fixture(length: number, shardCount = 1) {
  const db = new FakeDynamo(), now = { value: 1_800_000_000_000 };
  db.seed(tables.campaigns, { campaignId: { S: "campaign" }, length: { N: String(length) }, semanticsRevision: { S: "sem-1" }, buildId: { S: "build-1" } });
  db.seed(tables.runs, { runId: { S: "run" }, ownerId: { S: "guest" }, campaignId: { S: "campaign" }, campaignLength: { N: String(length) },
    candidateAllowance: { S: (1n << (4n * BigInt(length))).toString() }, allocatedCandidates: { S: "0" }, state: { S: "CREATED" }, revision: { S: "0" },
    outstandingUnits: { S: "0" }, outstandingCandidates: { S: "0" }, semanticsRevision: { S: "sem-1" }, buildId: { S: "build-1" } });
  let id = 0;
  const store = new DynamoRangeLeaseStore({ client: db, tables, clock: () => now.value, idFactory: () => `id-${++id}`,
    shardCount, maxShardProbes: shardCount, allocationChunkCandidates: "18446744073709551615", maxContentionRetries: 4 });
  return { db, store, now };
}
const req = (requestId: string, requestedCandidates: string, leaseDurationMs = 10_000) => ({ runId: "run", requestId, requestedCandidates, leaseDurationMs });

registerGuestLeaseContract("DynamoDB fake adapter", async () => {
  const { db, store, now } = fixture(2);
  return { port: store,
    createRun: async (runId, ownerId, length, allowance) => {
      const campaignId = `campaign-${runId}`;
      db.seed(tables.campaigns, { campaignId: { S: campaignId }, length: { N: String(length) }, semanticsRevision: { S: "sem-1" }, buildId: { S: "build-1" } });
      db.seed(tables.runs, { runId: { S: runId }, ownerId: { S: ownerId }, campaignId: { S: campaignId }, campaignLength: { N: String(length) },
        candidateAllowance: { S: allowance }, allocatedCandidates: { S: "0" }, state: { S: "CREATED" }, revision: { S: "0" },
        outstandingUnits: { S: "0" }, outstandingCandidates: { S: "0" }, semanticsRevision: { S: "sem-1" }, buildId: { S: "build-1" } });
    },
    advanceClock: milliseconds => { now.value += milliseconds; }, close: () => {} };
});

test("lazy allocation publishes cursor, READY inventory, and outbox atomically; lost response reconciles", async () => {
  const { db, store } = fixture(4);
  db.loseNextResponse = true;
  const outcome = await store.leaseOutcome(req("request-a", "16"), "guest");
  assert.equal(outcome.status, "leased");
  if (outcome.status !== "leased") return;
  assert.equal(outcome.assignment.interval.startId, "0");
  assert.equal(outcome.assignment.interval.endId, "16");
  assert.equal(db.get(tables.runs, { runId: "run" })?.allocatedCandidates?.S, "16");
  assert.equal([...db.items.keys()].filter(value => value.startsWith(`${tables.outbox}\0`)).length, 2, "allocation and lease remainder each publish one durable hint");
  const alloc = db.transactions.find(tx => tx.input.TransactItems?.some(a => "ConditionCheck" in a && a.ConditionCheck?.TableName === tables.campaigns));
  assert.equal(alloc?.input.TransactItems?.length, 4);
  const retry = await store.leaseOutcome(req("request-a", "16"), "guest");
  assert.deepEqual(retry, outcome, "idempotent response uses persisted assignment despite lost transaction response");
  assert.equal(db.transactions.length, 2);
});

test("lost lease transaction response reads idempotency record before considering new work", async () => {
  const { db, store } = fixture(2);
  db.beforeTransaction = tx => {
    if (!tx.input.TransactItems?.some(action => "Update" in action && action.Update?.TableName === tables.runs)) return;
    db.beforeTransaction = undefined;
    db.loseNextResponse = true;
  };
  const request = req("lost-lease-response", "5");
  const first = await store.leaseOutcome(request, "guest");
  assert.equal(first.status, "leased");
  assert.equal([...db.items.keys()].filter(value => value.startsWith(`${tables.jobs}\0`)).length, 1);
  assert.equal([...db.items.keys()].filter(value => value.startsWith(`${tables.leaseRequests}\0`)).length, 1);
  const transactionCount = db.transactions.length;
  assert.deepEqual(await store.leaseOutcome(request, "guest"), first);
  assert.equal(db.transactions.length, transactionCount);
});

test("length 16 represents the exact 2^64 exclusive endpoint and deadline clips the lease", async () => {
  const { db, store, now } = fixture(16);
  const run = db.get(tables.runs, { runId: "run" })!; run.expiresAtMs = { N: String(now.value + 100) };
  db.items.set(key(tables.runs, run), run);
  const outcome = await store.leaseOutcome(req("full-space", "18446744073709551615", 1_000), "guest");
  assert.equal(outcome.status, "leased");
  if (outcome.status !== "leased") return;
  assert.equal(outcome.assignment.interval.startId, "0");
  assert.equal(outcome.assignment.interval.endId, "18446744073709551615");
  assert.equal(Date.parse(outcome.assignment.lease.expiresAt), now.value + 100);
  const last = await store.leaseOutcome(req("last-candidate", "1", 10), "guest");
  assert.equal(last.status, "leased");
  if (last.status === "leased") assert.equal(last.assignment.interval.endId, "18446744073709551616");
  const transactionCount = db.transactions.length;
  now.value += 10;
  assert.deepEqual(await store.leaseOutcome(req("last-candidate", "1", 10), "guest"), { status: "waiting" });
  assert.equal(db.transactions.length, transactionCount, "expired idempotent request cannot allocate fresh work");
});

test("returned READY intervals issue a strictly higher lease generation", async () => {
  const { db, store } = fixture(2);
  db.seed(tables.readyIntervals, { campaignShard: { S: "campaign#00" }, readyKey: { S: "00000000000000000000" },
    readyId: { S: "return:old-job:2" }, campaignId: { S: "campaign" }, shardIndex: { N: "0" }, length: { N: "2" },
    semanticsRevision: { S: "sem-1" }, buildId: { S: "build-1" }, startId: { S: "0" }, endId: { S: "2" }, state: { S: "READY" },
    revision: { S: "0" }, leaseGeneration: { S: "2" } });
  const outcome = await store.leaseOutcome(req("reissued", "2"), "guest");
  assert.equal(outcome.status, "leased");
  if (outcome.status === "leased") assert.equal(outcome.assignment.lease.generation, "2");
});

test("owner, deadline boundary, canonical request identity, and no-overlap fences are enforced", async () => {
  const { db, store, now } = fixture(3);
  await assert.rejects(() => store.leaseOutcome(req("foreign", "1"), "other"), /another guest/);
  const first = await store.leaseOutcome(req("same", "2"), "guest");
  assert.equal(first.status, "leased");
  await assert.rejects(() => store.leaseOutcome(req("same", "1"), "guest"), /conflicting lease request/);
  const second = await store.leaseOutcome(req("next", "2"), "guest");
  assert.equal(second.status, "leased");
  if (first.status === "leased" && second.status === "leased") {
    assert.equal(first.assignment.interval.endId, second.assignment.interval.startId);
    assert.notEqual(first.assignment.jobId, second.assignment.jobId);
  }
  const run = db.get(tables.runs, { runId: "run" })!; run.expiresAtMs = { N: String(now.value) }; db.items.set(key(tables.runs, run), run);
  assert.deepEqual(await store.leaseOutcome(req("deadline", "1"), "guest"), { status: "expired" });
});

test("competing lease transactions fence revisions and produce disjoint intervals with exact counters", async () => {
  const { db, store } = fixture(3);
  const outcomes = await Promise.all([store.leaseOutcome(req("parallel-a", "4"), "guest"), store.leaseOutcome(req("parallel-b", "4"), "guest")]);
  const leased = outcomes.filter((outcome): outcome is Extract<typeof outcome, { status: "leased" }> => outcome.status === "leased");
  assert.equal(leased.length, 2);
  const intervals = leased.map(result => result.assignment.interval).sort((a, b) => BigInt(a.startId) < BigInt(b.startId) ? -1 : 1);
  assert.ok(BigInt(intervals[0].endId) <= BigInt(intervals[1].startId));
  assert.equal(db.get(tables.runs, { runId: "run" })?.allocatedCandidates?.S, "8");
  assert.equal(db.get(tables.runs, { runId: "run" })?.outstandingCandidates?.S, "8");
  assert.equal(db.get(tables.runs, { runId: "run" })?.outstandingUnits?.S, "2");
  const leaseTxs = db.transactions.filter(tx => tx.input.TransactItems?.some(action => "Update" in action && action.Update?.TableName === tables.runs));
  assert.ok(leaseTxs.length >= 2, "a contention retry may add a cancelled transaction attempt");
  assert.ok(leaseTxs.every(tx => tx.input.TransactItems?.some(action => "Update" in action && action.Update?.ConditionExpression?.includes("#revision = :revision"))));
});

test("campaign evaluator race cancels allocation without cursor movement or READY publication", async () => {
  const { db, store } = fixture(2);
  db.beforeTransaction = tx => {
    if (!tx.input.TransactItems?.some(action => "ConditionCheck" in action && action.ConditionCheck?.TableName === tables.campaigns)) return;
    db.beforeTransaction = undefined;
    db.get(tables.campaigns, { campaignId: "campaign" })!.buildId = { S: "changed-build" };
  };
  await assert.rejects(() => store.leaseOutcome(req("campaign-race", "1"), "guest"), /campaign config changed/);
  assert.equal(db.items.has(key(tables.readyIntervals, { campaignShard: { S: "campaign#00" }, readyKey: { S: "00000000000000000000" } })), false);
  assert.equal(db.get(tables.allocationShards, { shardId: "campaign#00" })?.nextId?.S, "0");
});
