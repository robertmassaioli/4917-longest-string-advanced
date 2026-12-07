import assert from "node:assert/strict";
import test from "node:test";
import { GetItemCommand, QueryCommand, TransactWriteItemsCommand } from "@aws-sdk/client-dynamodb";
import { parseAssignedInterval } from "../../shared/domain.ts";
import { DynamoRunLifecycleStore } from "./dynamo-run-lifecycle-store.ts";

type Item = Record<string, { S?: string; N?: string }>;
const s = (S: string) => ({ S });
const n = (N: number) => ({ N: String(N) });
const tables = { runs: "runs", jobs: "jobs", leaseRequests: "requests", leaseRenewals: "renewals", returnedJobs: "returned",
  readyIntervals: "ready", outbox: "outbox" };
const keyFields: Record<string, string[]> = { runs: ["runId"], jobs: ["jobId"], requests: ["requestKey"], renewals: ["renewalKey"],
  returned: ["jobId"], ready: ["campaignShard", "readyKey"], outbox: ["outboxId"] };
const keyOf = (table: string, item: Item) => `${table}\0${keyFields[table]!.map(key => item[key]?.S ?? item[key]?.N).join("\0")}`;
const nameOf = (names: Record<string, string>, token: string) => names[token] ?? token;

class FakeDynamo {
  items = new Map<string, Item>();
  loseNextResponse = false;
  seed(table: string, item: Item) { this.items.set(keyOf(table, item), structuredClone(item)); }
  async send(command: unknown): Promise<any> {
    if (command instanceof GetItemCommand) {
      const item = this.items.get(keyOf(command.input.TableName!, command.input.Key as Item));
      return item ? { Item: structuredClone(item) } : {};
    }
    if (command instanceof QueryCommand) {
      const values = command.input.ExpressionAttributeValues as Record<string, any>, table = command.input.TableName!;
      let matches = [...this.items.entries()].filter(([key]) => key.startsWith(`${table}\0`)).map(([, item]) => item);
      if (command.input.IndexName === "by-run") {
        const runId = values[":run"].S, after = values[":after"]?.S;
        matches = matches.filter(item => item.statusRunId?.S === runId && (!after || (item.statusJobSortKey?.S ?? "") > after))
          .sort((a, b) => a.statusJobSortKey!.S!.localeCompare(b.statusJobSortKey!.S!));
      } else if (command.input.IndexName === "by-due") {
        const shard = values[":shard"].S, due = Number(values[":now"].N);
        matches = matches.filter(item => item.leaseDueShard?.S === shard && Number(item.leaseDueAtMs?.N) <= due)
          .sort((a, b) => Number(a.leaseDueAtMs?.N) - Number(b.leaseDueAtMs?.N));
      }
      return { Items: matches.slice(0, command.input.Limit ?? matches.length).map(item => structuredClone(item)) };
    }
    assert.ok(command instanceof TransactWriteItemsCommand);
    const next = new Map([...this.items].map(([key, item]) => [key, structuredClone(item)]));
    for (const action of command.input.TransactItems ?? []) {
      if ("ConditionCheck" in action) {
        const c = action.ConditionCheck!, item = next.get(keyOf(c.TableName!, c.Key as Item));
        if (!item) throw Object.assign(new Error("condition failed"), { name: "TransactionCanceledException" });
        const names = c.ExpressionAttributeNames ?? {}, values = c.ExpressionAttributeValues ?? {};
        if (!c.ConditionExpression?.includes("OR")) for (const [alias, attr] of Object.entries(names)) {
          const valueAlias = new RegExp(`${alias}\\s*=\\s*(:[A-Za-z0-9]+)`).exec(c.ConditionExpression ?? "")?.[1];
          if (valueAlias && (item[attr]?.S !== values[valueAlias]?.S || item[attr]?.N !== values[valueAlias]?.N))
            throw Object.assign(new Error("condition failed"), { name: "TransactionCanceledException" });
        }
      } else if ("Put" in action) {
        const p = action.Put!, item = p.Item as Item, key = keyOf(p.TableName!, item);
        if (p.ConditionExpression?.includes("attribute_not_exists") && next.has(key))
          throw Object.assign(new Error("condition failed"), { name: "TransactionCanceledException" });
        next.set(key, structuredClone(item));
      } else if ("Update" in action) {
        const u = action.Update!, key = keyOf(u.TableName!, u.Key as Item), item = structuredClone(next.get(key));
        if (!item) throw Object.assign(new Error("missing item"), { name: "TransactionCanceledException" });
        const names = u.ExpressionAttributeNames ?? {}, values = u.ExpressionAttributeValues ?? {}, expression = u.UpdateExpression ?? "";
        const setters = expression.match(/SET (.*?)(?: REMOVE |$)/)?.[1] ?? "";
        for (const setter of setters.split(/,\s*/).filter(Boolean)) {
          const [left, right] = setter.split(/\s*=\s*/);
          if (left && right && values[right]) item[nameOf(names, left)] = structuredClone(values[right]);
        }
        const remove = expression.split(" REMOVE ")[1];
        if (remove) for (const field of remove.split(/,\s*/)) delete item[nameOf(names, field)];
        next.set(key, item);
      }
    }
    this.items = next;
    if (this.loseNextResponse) { this.loseNextResponse = false; throw Object.assign(new Error("lost response"), { name: "TimeoutError" }); }
    return {};
  }
  read(table: string, keys: Record<string, string>) {
    return this.items.get(keyOf(table, Object.fromEntries(Object.entries(keys).map(([key, value]) => [key, { S: value }]))));
  }
}

function fixture() {
  const db = new FakeDynamo(), now = { value: 1_800_000_000_000 };
  db.seed(tables.runs, { runId: s("run"), ownerId: s("guest"), state: s("ACTIVE"), revision: s("0"), expiresAtMs: n(now.value + 100_000),
    allocatedCandidates: s("2"), candidateAllowance: s("10"), outstandingUnits: s("1"), outstandingCandidates: s("2"), submittedCandidates: s("0") });
  const assignment = parseAssignedInterval({ protocolVersion: 1, kind: "assigned-interval", jobId: "job", campaignId: "campaign", runId: "run", length: 2,
    interval: { startId: "0", endId: "2" }, lease: { generation: "1", token: "token-1", expiresAt: new Date(now.value + 500).toISOString() },
    evaluator: { semanticsRevision: "sem-1", buildId: "build-1" } });
  db.seed(tables.jobs, { jobId: s("job"), runId: s("run"), ownerId: s("guest"), campaignId: s("campaign"), length: n(2), shardIndex: n(0),
    startId: s("0"), endId: s("2"), state: s("LEASED"), generation: s("1"), leaseToken: s("token-1"), leaseExpiresAtMs: n(now.value + 500),
    revision: s("0"), semanticsRevision: s("sem-1"), buildId: s("build-1"), leaseRequestKey: s("lease-key"), statusRunId: s("run"),
    statusJobSortKey: s("job"), leaseDueShard: s("07"), leaseDueAtMs: n(now.value + 500) });
  db.seed(tables.leaseRequests, { requestKey: s("lease-key"), assignmentJson: s(JSON.stringify(assignment)), expiresAtMs: n(now.value + 500) });
  const store = new DynamoRunLifecycleStore({ client: db, tables, runPort: { getRun: async () => ({
    runId: "run", guestId: "guest", campaignId: "campaign", candidateAllowance: "10", allocatedCandidates: "2", state: "active",
    createdAt: new Date(now.value).toISOString(), stopCondition: { kind: "manual" }, expiresAt: null,
  }) }, jobsByRunIndex: "by-run", jobsByLeaseDueIndex: "by-due", clock: () => now.value, maxReturnPage: 4 });
  return { db, now, store, assignment };
}

test("renewal persists an immutable outcome and synchronizes the original lease view", async () => {
  const { db, now, store, assignment } = fixture();
  const request = { runId: "run", requestId: "renew-a", assignment, leaseDurationMs: 2_000 };
  const [first, competing] = await Promise.all([store.renewLease(request, "guest"), store.renewLease(request, "guest")]);
  assert.equal(first.status, "renewed");
  assert.deepEqual(competing, first);
  assert.deepEqual(await store.renewLease(request, "guest"), first);
  assert.equal(db.read(tables.leaseRequests, { requestKey: "lease-key" })?.expiresAtMs?.N, String(now.value + 2_000));
  assert.equal(db.read(tables.jobs, { jobId: "job" })?.leaseDueAtMs?.N, String(now.value + 2_000));
  assert.equal([...db.items.keys()].filter(key => key.startsWith(`${tables.leaseRenewals}\0`)).length, 1);
  now.value += 2_000;
  assert.deepEqual(await store.renewLease(request, "guest"), first, "persisted renewals replay after the lease deadline");
});

test("renewal retries replay their original outcomes after later renewals and stop", async () => {
  const { db, now, store, assignment } = fixture();
  const firstRequest = { runId: "run", requestId: "renew-first", assignment, leaseDurationMs: 2_000 };
  const first = await store.renewLease(firstRequest, "guest");
  assert.equal(first.status, "renewed");
  if (first.status !== "renewed") return;

  now.value += 100;
  const secondRequest = { runId: "run", requestId: "renew-second", assignment: first.assignment, leaseDurationMs: 3_000 };
  const second = await store.renewLease(secondRequest, "guest");
  assert.equal(second.status, "renewed");
  assert.notDeepEqual(second, first);

  await store.stopRun("run", "guest", 4);
  assert.equal(db.read(tables.runs, { runId: "run" })?.state?.S, "STOPPED");
  assert.deepEqual(await store.renewLease(firstRequest, "guest"), first);
  assert.deepEqual(await store.renewLease(secondRequest, "guest"), second);
});

test("ambiguous renewal commit resolves from immutable request outcome", async () => {
  const { db, store, assignment } = fixture();
  db.loseNextResponse = true;
  const result = await store.renewLease({ runId: "run", requestId: "renew-lost", assignment, leaseDurationMs: 2_000 }, "guest");
  assert.equal(result.status, "renewed");
  assert.equal([...db.items.keys()].filter(key => key.startsWith(`${tables.leaseRenewals}\0`)).length, 1);
});

test("stop returns unfinished work atomically and preserves exact interval/counters for reissue", async () => {
  const { db, store } = fixture();
  const page = await store.stopRun("run", "guest", 4);
  assert.equal(page.returnedCount, 1);
  assert.equal(db.read(tables.runs, { runId: "run" })?.state?.S, "STOPPED");
  assert.equal(db.read(tables.runs, { runId: "run" })?.allocatedCandidates?.S, "0");
  assert.equal(db.read(tables.runs, { runId: "run" })?.outstandingUnits?.S, "0");
  assert.equal(db.read(tables.jobs, { jobId: "job" })?.state?.S, "RETURNED");
  assert.equal(db.read(tables.readyIntervals, { campaignShard: "campaign#00", readyKey: "00000000000000000000" })?.leaseGeneration?.S, "2");
  assert.equal([...db.items.values()].filter(item => item.kind?.S === "READY_INTERVAL").length, 1);
});

test("run status pages use opaque run-bound keysets and report counters independently", async () => {
  const { store } = fixture();
  const page = await store.runStatus("run", "guest", { limit: 1 });
  assert.equal(page.outstandingLeases.length, 1);
  assert.equal(page.nextCursor, null);
  assert.equal(page.outstandingUnits, 1);
  await assert.rejects(() => store.runStatus("other", "guest", { cursor: "eyJ2IjoxLCJydW5JZCI6InJ1biIsInNvcnRLZXkiOiJqb2IifQ" }), /run does not exist/);
});

test("due recovery strongly rereads and returns expired active leases once", async () => {
  const { db, now, store } = fixture();
  now.value += 501;
  assert.equal(await store.recoverDueLeases(10, "run", "guest"), 1);
  assert.equal(await store.recoverDueLeases(10, "run", "guest"), 0);
  assert.equal(db.read(tables.runs, { runId: "run" })?.outstandingCandidates?.S, "0");
  assert.equal(db.read(tables.readyIntervals, { campaignShard: "campaign#00", readyKey: "00000000000000000000" })?.leaseGeneration?.S, "2");
});
