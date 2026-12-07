import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { GetItemCommand, PutItemCommand, QueryCommand, TransactWriteItemsCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { runWinnerReplayOne } from "../../coordinator/core/winner-replay-runner.ts";
import { createSqsWinnerReplayHandler, runWinnerReplayRepair } from "./sqs-winner-replay-handler.ts";
import { DynamoWinnerReplayStore } from "./dynamo-winner-replay-store.ts";
import { runPersistentWinnerReplayRepair } from "./winner-replay-repair-state.ts";

const jobs = "replay-jobs", outbox = "outbox", digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const s = (S: string) => ({ S }), n = (N: number) => ({ N: String(N) });
const keyOf = (table: string, key: Record<string, any>) => `${table}\0${Object.keys(key)[0]}\0${Object.values(key)[0].S}`;
const conditional = () => Object.assign(new Error("conditional mismatch"), { name: "ConditionalCheckFailedException" });
function assertExpressionAliases(input: { UpdateExpression?: string; ConditionExpression?: string; KeyConditionExpression?: string;
  ExpressionAttributeNames?: Record<string, string> }) {
  const expressions = [input.UpdateExpression, input.ConditionExpression, input.KeyConditionExpression].filter(Boolean).join(" ");
  for (const alias of new Set(expressions.match(/#[A-Za-z0-9_]+/g) ?? [])) assert.ok(input.ExpressionAttributeNames?.[alias], `missing DynamoDB expression alias ${alias}`);
}
function assertActionAliases(action: any) {
  const input = action.Update ?? action.ConditionCheck;
  if (input) assertExpressionAliases(input);
}

class FakeDynamo {
  items = new Map<string, Record<string, any>>(); now = 100; ambiguous = false;
  async send(command: unknown): Promise<any> {
    if (command instanceof GetItemCommand) { const item = this.items.get(keyOf(command.input.TableName!, command.input.Key as any)); return item ? { Item: structuredClone(item) } : {}; }
    if (command instanceof PutItemCommand) { this.seed(command.input.Item as any, command.input.TableName!); return {}; }
    if (command instanceof UpdateItemCommand) {
      const input = command.input as any, k = keyOf(input.TableName, input.Key), item = this.items.get(k); if (!item) throw conditional();
      assertExpressionAliases(input);
      const names = input.ExpressionAttributeNames, values = input.ExpressionAttributeValues, read = (n: string) => item[names[n]];
      if (values[":continuation"]) {
        if (read("#state")?.S !== values[":running"].S || read("#generation")?.S !== values[":generation"].S || read("#revision")?.S !== values[":revision"].S ||
            read("#checkpointRevision")?.S !== values[":checkpointRevision"].S || read("#token")?.S !== values[":token"].S || Number(read("#lease")?.N) <= Number(values[":now"].N)) throw conditional();
        const set = input.UpdateExpression.split(/\s+REMOVE\s+/)[0].replace(/^SET\s+/, "");
        for (const part of set.split(", ")) { const [attribute, value] = part.split(" = "); item[names[attribute]] = structuredClone(values[value]); }
        const remove = input.UpdateExpression.match(/\s+REMOVE\s+(.+)$/)?.[1]; if (remove) for (const alias of remove.split(", ")) delete item[names[alias]];
        return {};
      }
      if (read("#generation")?.S !== values[":old"]?.S || read("#revision")?.S !== values[":revision"]?.S || Number(read("#due")?.N) > Number(values[":now"]?.N) ||
          (read("#state")?.S !== values[":queued"]?.S && !(read("#state")?.S === values[":running"]?.S && Number(read("#lease")?.N) <= Number(values[":now"]?.N)))) throw conditional();
      item[names["#state"]] = values[":running"]; item[names["#generation"]] = values[":generation"]; item[names["#token"]] = values[":token"];
      item[names["#lease"]] = values[":lease"]; item[names["#pendingDue"]] = values[":lease"];
      item[names["#attempts"]] = n(Number(item[names["#attempts"]]?.N ?? 0) + 1); return {};
    }
    if (command instanceof QueryCommand) {
      const input = command.input as any, names = input.ExpressionAttributeNames, values = input.ExpressionAttributeValues;
      assertExpressionAliases(input);
      const rows = [...this.items.entries()].filter(([k, item]) => k.startsWith(`${input.TableName}\0`) && item[names["#shard"]]?.S === values[":shard"].S &&
        Number(item[names["#pendingDue"]]?.N) <= Number(values[":now"].N)).map(([, item]) => item).slice(0, input.Limit);
      return { Items: structuredClone(rows) };
    }
    assert.ok(command instanceof TransactWriteItemsCommand);
    for (const action of command.input.TransactItems ?? []) assertActionAliases(action);
    const cloned = new Map([...this.items].map(([k, v]) => [k, structuredClone(v)]));
    for (const action of command.input.TransactItems ?? []) {
      if ("Put" in action) {
        const put = action.Put!, k = keyOf(put.TableName!, put.Item as any);
        if (cloned.has(k)) throw Object.assign(new Error("duplicate item"), { name: "TransactionCanceledException" });
        cloned.set(k, structuredClone(put.Item as any)); continue;
      }
      const update = action.Update!, k = keyOf(update.TableName!, update.Key as any), item = cloned.get(k); if (!item) throw conditional();
      const names = update.ExpressionAttributeNames as any, values = update.ExpressionAttributeValues as any;
      const condition = update.ConditionExpression ?? "";
      if (condition.includes("#state = :running") && item[names["#state"]]?.S !== values[":running"].S) throw conditional();
      if (condition.includes("#generation = :generation") && item[names["#generation"]]?.S !== values[":generation"].S) throw conditional();
      if (condition.includes("#revision = :revision") && item[names["#revision"]]?.S !== values[":revision"].S) throw conditional();
      if (condition.includes("#checkpointRevision = :checkpointRevision") && item[names["#checkpointRevision"]]?.S !== values[":checkpointRevision"].S) throw conditional();
      if (condition.includes("#token = :token") && item[names["#token"]]?.S !== values[":token"].S) throw conditional();
      if (condition.includes("#state = :continuation") && item[names["#state"]]?.S !== values[":continuation"].S) throw conditional();
      if (condition.includes("#sourceBuild = :sourceBuild") && item[names["#sourceBuild"]]?.S !== values[":sourceBuild"].S) throw conditional();
      if (condition.includes("attribute_not_exists(#sourceBuild)") && item[names["#sourceBuild"]] !== undefined) throw conditional();
      for (const [name, value] of [["#state", ":running"], ["#generation", ":generation"], ["#revision", ":revision"], ["#checkpointRevision", ":checkpointRevision"],
        ["#token", ":token"], ["#semantics", ":semantics"], ["#length", ":length"], ["#candidate", ":candidate"], ["#claimed", ":claimed"]] as const) {
        if (values[value] && condition.includes(`${name} = ${value}`) && JSON.stringify(item[names[name]]) !== JSON.stringify(values[value])) throw conditional();
      }
      if (condition.includes("#lease > :now") && Number(item[names["#lease"]]?.N ?? 0) <= Number(values[":now"].N)) throw conditional();
      if (condition.includes("#due <= :now") && Number(item[names["#due"]]?.N ?? 0) > Number(values[":now"].N)) throw conditional();
      if (condition.includes("#lease <= :now") && Number(item[names["#lease"]]?.N ?? Infinity) > Number(values[":now"].N)) throw conditional();
      if (condition.includes("#pendingDue <= :now") && Number(item[names["#pendingDue"]]?.N ?? Infinity) > Number(values[":now"].N)) throw conditional();
      const set = update.UpdateExpression.split(/\s+REMOVE\s+/)[0].replace(/^SET\s+/, "");
      for (const fragment of set.split(", ")) {
        const [attribute, value] = fragment.split(" = "); if (values[value]) item[names[attribute]] = structuredClone(values[value]);
      }
      const remove = update.UpdateExpression.match(/\s+REMOVE\s+(.+)$/)?.[1]; if (remove) for (const name of remove.split(", ")) delete item[names[name]];
    }
    this.items = cloned;
    if (this.ambiguous) { this.ambiguous = false; throw Object.assign(new Error("response lost after durable commit"), { name: "TimeoutError" }); }
    return {};
  }
  seed(item: Record<string, any>, table = jobs) { this.items.set(keyOf(table, item), structuredClone(item)); }
  item(table: string, key: string) { return this.items.get(`${table}\0${table === outbox ? "outboxId" : "replayId"}\0${key}`); }
}

function fixture() {
  const db = new FakeDynamo();
  db.seed({ replayId: s("replay-a"), semanticsRevision: s("machine-v1"), sourceEvaluatorBuildId: s("browser-build-a"), length: n(6), candidateId: s("18446744073709551615"), claimedScore: s("12"),
    state: s("QUEUED"), generation: s("9007199254740993"), revision: s("0"), dueAtMs: n(100), pendingShard: s("00"), pendingDueAtMs: n(100),
    checkpointPointer: s(""), checkpointRevision: s("0"), failureCount: n(0) });
  const store = new DynamoWinnerReplayStore({ client: db, replayJobs: jobs, outbox, pendingIndex: "due", clock: () => db.now, token: () => `token-${db.now}`, baseBackoffMs: 5, maxBackoffMs: 50 });
  const objects = new Map<string, Uint8Array>();
  const objectStore = {
    async put(bytes: Uint8Array) { const ref = { version: 1 as const, sha256: digest(bytes), length: bytes.byteLength }; objects.set(ref.sha256, Uint8Array.from(bytes)); return ref; },
    async read(ref: { sha256: string }) { const bytes = objects.get(ref.sha256); if (!bytes) throw new Error("missing checkpoint"); return bytes; },
  };
  return { db, store, objectStore };
}

test("claims use decimal generation fencing and one pending slice persists an immutable continuation checkpoint", async () => {
  const f = fixture();
  const generationClaim = await f.store.claimWinnerReplay("replay-a", 100); assert.ok(generationClaim); assert.equal(generationClaim.generation, "9007199254740994");
  const g = fixture();
  const outcome = await runWinnerReplayOne({ replayId: "replay-a", leaseMs: 100, store: g.store, objects: g.objectStore,
    executor: { semanticsRevision: "machine-v1", buildId: "native-build-9", async runSlice(input) { assert.equal(input.checkpoint, null); return { status: "pending", actualScore: "0", steps: "100", checkpoint: Buffer.from("checkpoint-v1") }; } } });
  assert.equal(outcome, "pending");
  const row = g.db.item(jobs, "replay-a")!; assert.equal(row.state.S, "PENDING_CONTINUATION"); assert.equal(row.revision.S, "1"); assert.equal(row.checkpointRevision.S, "1");
  const ref = JSON.parse(row.checkpointPointer.S); assert.equal(ref.sha256, digest(Buffer.from("checkpoint-v1")));
  assert.equal(g.db.item(outbox, "replay:replay-a:1"), undefined, "a successful slice waits for the scheduled due dispatcher");
  g.db.now = 60_100;
  assert.equal(await g.store.notifyDueWinnerReplay("replay-a"), true);
  assert.ok(g.db.item(outbox, "replay:replay-a:1"));
  const next = await runWinnerReplayOne({ replayId: "replay-a", leaseMs: 100, store: g.store, objects: g.objectStore,
    executor: { semanticsRevision: "machine-v1", buildId: "native-build-9", async runSlice(input) { assert.equal(Buffer.from(input.checkpoint!).toString(), "checkpoint-v1"); return { status: "halted", actualScore: "12", steps: "150" }; } } });
  assert.equal(next, "replayed"); assert.equal(g.db.item(jobs, "replay-a")!.state.S, "REPLAYED");
  assert.equal(g.db.item(jobs, "replay-a")!.executorBuildId.S, "native-build-9");
  assert.equal(g.db.item(jobs, "replay-a")!.checkpointPointer, undefined);
});

test("multi-slice replay is equivalent to one uninterrupted deterministic replay", async () => {
  const uninterrupted = fixture(), sliced = fixture();
  const single = await runWinnerReplayOne({ replayId: "replay-a", leaseMs: 100, store: uninterrupted.store, objects: uninterrupted.objectStore,
    executor: { semanticsRevision: "machine-v1", buildId: "native-build-9", async runSlice() { return { status: "halted", actualScore: "12", steps: "3" }; } } });
  assert.equal(single, "replayed");
  let offset = 0;
  for (let sliceNo = 0; sliceNo < 3; sliceNo++) {
    if (sliceNo) { sliced.db.now = 100 + sliceNo * 60_000; assert.equal(await sliced.store.notifyDueWinnerReplay("replay-a"), true); }
    const outcome = await runWinnerReplayOne({ replayId: "replay-a", leaseMs: 100, store: sliced.store, objects: sliced.objectStore,
      executor: { semanticsRevision: "machine-v1", buildId: "native-build-9", async runSlice(input) {
        const restored = input.checkpoint ? Number(Buffer.from(input.checkpoint).toString()) : 0;
        offset = restored + 1;
        return offset < 3 ? { status: "pending", actualScore: "0", steps: String(offset), checkpoint: Buffer.from(String(offset)) }
          : { status: "halted", actualScore: "12", steps: String(offset) };
      } } });
    assert.equal(outcome, sliceNo < 2 ? "pending" : "replayed");
  }
  const singleRow = uninterrupted.db.item(jobs, "replay-a")!, slicedRow = sliced.db.item(jobs, "replay-a")!;
  assert.deepEqual([slicedRow.state.S, slicedRow.actualScore.S, slicedRow.steps.S], [singleRow.state.S, singleRow.actualScore.S, singleRow.steps.S]);
  assert.equal(slicedRow.checkpointPointer, undefined);
});

test("expired claim cannot commit; a new claim fences it with a larger decimal generation", async () => {
  const f = fixture(); const old = await f.store.claimWinnerReplay("replay-a", 10); assert.ok(old);
  f.db.now = 111; const fresh = await f.store.claimWinnerReplay("replay-a", 10); assert.ok(fresh); assert.equal(fresh.generation, "9007199254740995");
  await assert.rejects(() => f.store.commitWinnerReplaySlice(old!, { status: "halted", actualScore: "12", steps: "1" }), /conditional/i);
});

test("infrastructure failure defers the job as pending with a fresh dispatch revision", async () => {
  const f = fixture();
  await assert.rejects(() => runWinnerReplayOne({ replayId: "replay-a", leaseMs: 100, store: f.store, objects: f.objectStore,
    executor: { semanticsRevision: "machine-v1", buildId: "native-build-9", async runSlice() { throw new Error("native process unavailable"); } } }), /native process unavailable/);
  const row = f.db.item(jobs, "replay-a")!; assert.equal(row.state.S, "PENDING_CONTINUATION"); assert.equal(row.failureCount.N, "1");
  assert.equal(row.revision.S, "1"); assert.equal(row.actualScore, undefined); assert.equal(f.db.item(outbox, "replay:replay-a:1"), undefined);
  f.db.now = 105; assert.equal(await f.store.notifyDueWinnerReplay("replay-a"), true); assert.ok(f.db.item(outbox, "replay:replay-a:1"));
});

test("ambiguous commit is reconciled from durable revision and is not rerun as a false failure", async () => {
  const f = fixture(); const claim = await f.store.claimWinnerReplay("replay-a", 100); assert.ok(claim); f.db.ambiguous = true;
  const outcome = await f.store.commitWinnerReplaySlice(claim!, { status: "halted", actualScore: "12", steps: "25" });
  assert.equal(outcome, "replayed"); assert.equal(f.db.item(jobs, "replay-a")!.state.S, "REPLAYED");
});

test("scheduled repair re-notifies a stale QUEUED job with a fresh revision while preserving its state", async () => {
  const f = fixture();
  assert.equal(await f.store.notifyDueWinnerReplay("replay-a"), true);
  let row = f.db.item(jobs, "replay-a")!;
  assert.equal(row.state.S, "QUEUED"); assert.equal(row.revision.S, "1");
  assert.ok(f.db.item(outbox, "replay:replay-a:1"));
  f.db.now = 60_100;
  assert.equal(await f.store.notifyDueWinnerReplay("replay-a"), true);
  row = f.db.item(jobs, "replay-a")!;
  assert.equal(row.state.S, "QUEUED"); assert.equal(row.revision.S, "2");
  assert.ok(f.db.item(outbox, "replay:replay-a:2"));
});

test("SQS handler returns partial failures and repair bounds jobs per invocation", async () => {
  const f = fixture(); let calls = 0;
  const handler = createSqsWinnerReplayHandler({ store: f.store, objects: f.objectStore, leaseMs: 100,
    executor: { semanticsRevision: "machine-v1", buildId: "native-build-9", async runSlice() { calls++; return { status: "halted", actualScore: "0", steps: "0" }; } } });
  const response = await handler({ Records: [
    { messageId: "bad", body: "not-json" },
    { messageId: "good", body: JSON.stringify({ version: 1, eventId: "replay:replay-a:0", kind: "RUN_WINNER_REPLAY", replayId: "replay-a" }) },
  ] });
  assert.deepEqual(response.batchItemFailures, [{ itemIdentifier: "bad" }]); assert.equal(calls, 1);
  const budgetDb = fixture(); let budgetCalls = 0;
  const budgetHandler = createSqsWinnerReplayHandler({ store: budgetDb.store, objects: budgetDb.objectStore, leaseMs: 100,
    budget: { remainingMs: () => 20, minimumMs: 50 },
    executor: { semanticsRevision: "machine-v1", buildId: "native-build-9", async runSlice() { budgetCalls++; return { status: "halted", actualScore: "0", steps: "0" }; } } });
  const budgetResult = await budgetHandler({ Records: [{ messageId: "budget", body: JSON.stringify({ version: 1, eventId: "replay:x:0", kind: "RUN_WINNER_REPLAY", replayId: "replay-a" }) }] });
  assert.deepEqual(budgetResult.batchItemFailures, [{ itemIdentifier: "budget" }]); assert.equal(budgetCalls, 0);
  const failedRun = fixture();
  const failureHandler = createSqsWinnerReplayHandler({ store: failedRun.store, objects: failedRun.objectStore, leaseMs: 100,
    executor: { semanticsRevision: "machine-v1", buildId: "native-build-9", async runSlice() { throw new Error("native worker failed"); } } });
  const failedResponse = await failureHandler({ Records: [{ messageId: "worker-failure", body: JSON.stringify({ version: 1,
    eventId: "replay:replay-a:0", kind: "RUN_WINNER_REPLAY", replayId: "replay-a" }) }] });
  assert.deepEqual(failedResponse.batchItemFailures, [{ itemIdentifier: "worker-failure" }]);
  assert.equal(failedRun.db.item(jobs, "replay-a")!.state.S, "PENDING_CONTINUATION", "worker failures are retryable and are not candidate rejections");
  let notified = 0;
  const repaired = await runWinnerReplayRepair({ store: { async listDueWinnerReplays(_shard, limit) { return { replayIds: ["replay-a", "replay-b"].slice(0, limit) }; }, async notifyDueWinnerReplay() { notified++; return true; } },
    shardCount: 16, pageSize: 100, maxPagesPerShard: 4, maxJobsPerInvocation: 1 });
  assert.equal(repaired.examined, 1); assert.equal(notified, 1);
});

test("persistent replay repair rotates its starting shard and carries forward bounded cursors", async () => {
  const db = new FakeDynamo(), seen: string[] = [];
  const store = { async listDueWinnerReplays(shard: string, _limit: number, cursor?: Record<string, unknown>) {
    seen.push(`${shard}:${cursor?.after ?? "start"}`); return { replayIds: [], cursor: shard === "03" && !cursor ? { after: "page-1" } : undefined };
  }, async notifyDueWinnerReplay() { return true; } };
  const bounds = { pageSize: 1, maxPagesPerShard: 1, maxJobsPerInvocation: 10 };
  const first = await runPersistentWinnerReplayRepair({ client: db, stateTable: "state", store, bounds });
  assert.equal(first.nextStartingShard, 1);
  assert.deepEqual(seen.slice(0, 4), ["00:start", "01:start", "02:start", "03:start"]);
  seen.length = 0;
  const second = await runPersistentWinnerReplayRepair({ client: db, stateTable: "state", store, bounds });
  assert.equal(second.nextStartingShard, 2);
  assert.equal(seen[0], "01:start", "the persisted shard rotation advances each invocation");
  assert.ok(seen.includes("03:page-1"), "an unfinished shard cursor resumes on the next sweep");
  const state = db.items.get("state\0stateId\0winner-replay-repair-v1")!;
  assert.equal(state.nextStartingShard.S, "2");
});
