import assert from "node:assert/strict";
import test from "node:test";
import { GetItemCommand, QueryCommand, ScanCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { SendMessageCommand } from "@aws-sdk/client-sqs";
import { backfillLegacyOutbox, createOutboxStreamHandler, dispatchOutboxEvent, DynamoOutboxStore, runOutboxRepair, shardFor, type IngestJobEnvelope } from "./dynamo-outbox.ts";

const table = "outbox-test";
const envelope = (eventId = "ingest:one"): IngestJobEnvelope => ({ version: 1, eventId, kind: "INGEST_SUBMISSION", submissionId: "submission-one", jobId: "job-one" });
const itemFor = (eventId = "ingest:one", now = 100) => ({ outboxId: { S: eventId }, eventId: { S: eventId }, kind: { S: "INGEST_SUBMISSION" },
  submissionId: { S: "submission-one" }, jobId: { S: "job-one" }, payloadJson: { S: JSON.stringify(envelope(eventId)) }, createdAtMs: { N: String(now) },
  dispatchState: { S: "PENDING" }, generation: { S: "0" }, dueAtMs: { N: String(now) }, failureCount: { N: "0" }, pendingShard: { S: shardFor(eventId) }, pendingDueAtMs: { N: String(now) } });
const conditional = () => Object.assign(new Error("conditional failed"), { name: "ConditionalCheckFailedException" });
function assertExpressionAliases(input: { UpdateExpression?: string; ConditionExpression?: string; KeyConditionExpression?: string; FilterExpression?: string;
  ExpressionAttributeNames?: Record<string, string> }) {
  const expressions = [input.UpdateExpression, input.ConditionExpression, input.KeyConditionExpression, input.FilterExpression].filter(Boolean).join(" ");
  for (const alias of new Set(expressions.match(/#[A-Za-z0-9_]+/g) ?? [])) assert.ok(input.ExpressionAttributeNames?.[alias], `missing DynamoDB expression alias ${alias}`);
}

class FakeDynamo {
  readonly items = new Map<string, Record<string, any>>();
  beforeUpdate?: () => void;
  updateCount = 0;
  key(key: Record<string, { S?: string }>) { return Object.values(key)[0].S!; }
  seed(item: Record<string, any>) { this.items.set(item.outboxId.S, structuredClone(item)); }
  async send(command: unknown): Promise<any> {
    if (command instanceof GetItemCommand) {
      const item = this.items.get(this.key(command.input.Key as any));
      return item ? { Item: structuredClone(item) } : {};
    }
    if (command instanceof UpdateItemCommand) {
      assertExpressionAliases(command.input);
      this.beforeUpdate?.(); this.beforeUpdate = undefined;
      this.updateCount++;
      const id = this.key(command.input.Key as any), item = this.items.get(id);
      if (!item) throw conditional();
      const names = command.input.ExpressionAttributeNames ?? {}, values = command.input.ExpressionAttributeValues ?? {};
      const attr = (name: string) => names[name];
      const val = (name: string) => values[name];
      const read = (name: string) => item[attr(name)];
      const same = (a: any, b: any) => a?.S === b?.S && a?.N === b?.N;
      const expr = command.input.ConditionExpression ?? "";
      if (expr.includes("#leaseToken = :token") && (!same(read("#leaseToken"), val(":token")) || !same(read("#generation"), val(":generation")))) throw conditional();
      if (expr.includes("#leaseUntilMs > :now") && Number(read("#leaseUntilMs")?.N ?? 0) <= Number(val(":now")?.N)) throw conditional();
      if (expr.includes("#generation = :oldGeneration") && (!same(read("#generation"), val(":oldGeneration")) || Number(read("#dueAtMs")?.N ?? 0) > Number(val(":now")?.N) ||
          (read("#state")?.S === "DISPATCHED" || read("#state")?.S === "FAILED" || (read("#state")?.S === "DISPATCHING" && Number(read("#leaseUntilMs")?.N ?? Infinity) > Number(val(":now")?.N))))) throw conditional();
      if (expr === "attribute_not_exists(#state)" && read("#state")) throw conditional();
      const update = command.input.UpdateExpression!;
      for (const part of update.split(/\s+REMOVE\s+/)[0].replace(/^SET\s+/, "").split(", ")) {
        const [key, value] = part.split(" = "); item[attr(key)] = structuredClone(val(value));
      }
      const remove = update.match(/\s+REMOVE\s+(.+)$/)?.[1];
      if (remove) for (const key of remove.split(", ")) delete item[attr(key)];
      return {};
    }
    if (command instanceof QueryCommand) {
      assertExpressionAliases(command.input);
      const values = command.input.ExpressionAttributeValues!;
      const [shard, now] = Object.values(values);
      const start = command.input.ExclusiveStartKey ? Number(command.input.ExclusiveStartKey.outboxId.S.split(":").at(-1)) : -1;
      const rows = [...this.items.values()].filter(x => x.pendingShard?.S === shard.S && Number(x.pendingDueAtMs?.N) <= Number(now.N))
        .sort((a, b) => Number(a.pendingDueAtMs.N) - Number(b.pendingDueAtMs.N) || a.outboxId.S.localeCompare(b.outboxId.S));
      const page = rows.filter((_, i) => i > start).slice(0, command.input.Limit);
      const last = rows.indexOf(page.at(-1));
      return { Items: structuredClone(page), LastEvaluatedKey: last >= 0 && last + 1 < rows.length ? { outboxId: { S: `cursor:${last}` } } : undefined };
    }
    if (command instanceof ScanCommand) {
      const rows = [...this.items.values()].filter(x => !x.dispatchState);
      const page = rows.slice(0, command.input.Limit);
      return { Items: structuredClone(page), LastEvaluatedKey: rows.length > page.length ? { outboxId: page.at(-1).outboxId } : undefined };
    }
    throw new Error(`unexpected command ${String(command)}`);
  }
}
const storeFor = (db: FakeDynamo, clock: () => number, token = () => "token") => new DynamoOutboxStore({ client: db, table, pendingIndex: "pending-index", clock, token, baseBackoffMs: 10, maxBackoffMs: 25 });

test("claims use conditional generation fencing and expired leases can be reclaimed", async () => {
  const db = new FakeDynamo(); db.seed(itemFor()); let now = 100;
  const store = storeFor(db, () => now, () => `token-${now}`);
  const first = await store.claim("ingest:one", 20); assert.ok(first);
  assert.equal(await store.claim("ingest:one", 20), null, "a live claim excludes contention");
  now = 121;
  const second = await store.claim("ingest:one", 20); assert.ok(second);
  assert.equal(second.generation, "2");
  await assert.rejects(() => store.markDispatched(first!), /conditional/i, "stale generation/token cannot finish reclaimed work");
  await assert.rejects(() => store.defer(first!, { message: "expired worker" }), /conditional/i, "expired worker cannot defer reclaimed work");
  await store.markDispatched(second!);
  assert.equal(db.items.get("ingest:one")!.dispatchState.S, "DISPATCHED");
});

test("markDispatched supplies aliases for every DynamoDB update expression path", async () => {
  const commands: UpdateItemCommand[] = [];
  const client = { async send(command: unknown) { assert.ok(command instanceof UpdateItemCommand); commands.push(command); return {}; } };
  const store = storeFor(client as any, () => 100);
  await store.markDispatched({ eventId: "e", generation: "1", token: "t", leaseUntilMs: 200, envelope: envelope("e") });
  const input = commands[0].input;
  const expressions = `${input.UpdateExpression} ${input.ConditionExpression}`;
  const aliases = [...new Set(expressions.match(/#[A-Za-z0-9_]+/g) ?? [])];
  assert.deepEqual(aliases.filter(alias => !input.ExpressionAttributeNames?.[alias]), []);
  assert.ok(input.ExpressionAttributeNames?.["#pendingShard"]);
  assert.ok(input.ExpressionAttributeNames?.["#pendingDueAtMs"]);
});

test("crash before send is reclaimed; ambiguous post-send failure retries with stable eventId", async () => {
  const db = new FakeDynamo(); db.seed(itemFor()); let now = 100;
  const store = storeFor(db, () => now, () => `token-${now}`);
  const abandoned = await store.claim("ingest:one", 10); assert.ok(abandoned);
  now = 111;
  const sent: IngestJobEnvelope[] = [];
  const ambiguous = { async send(e: IngestJobEnvelope) { sent.push(e); throw new Error("response lost after SQS accepted message"); } };
  await assert.rejects(() => dispatchOutboxEvent(store, ambiguous, "ingest:one", 10), /response lost/);
  assert.deepEqual(sent.map(e => e.eventId), ["ingest:one"]);
  const row = db.items.get("ingest:one")!;
  assert.equal(row.dispatchState.S, "PENDING"); assert.equal(row.failureCount.N, "1"); assert.equal(row.dueAtMs.N, "121");
  now = 121;
  await dispatchOutboxEvent(store, { async send(e) { sent.push(e); } }, "ingest:one", 10);
  assert.equal(sent[0].eventId, sent[1].eventId);
  assert.equal(db.items.get("ingest:one")!.dispatchState.S, "DISPATCHED");
});

test("expired claims remain indexed and repair recovers a crash before send", async () => {
  const db = new FakeDynamo(); db.seed(itemFor()); let now = 100;
  const store = storeFor(db, () => now, () => "abandoned-token");
  const abandoned = await store.claim("ingest:one", 10);
  assert.ok(abandoned);
  assert.equal(db.items.get("ingest:one")!.pendingDueAtMs.N, "110");
  now = 110;
  const sent: string[] = [];
  const result = await runOutboxRepair({ store, sender: { async send(e) { sent.push(e.eventId); } }, shardCount: 16,
    pageSize: 10, maxPagesPerShard: 1, leaseMs: 10 });
  assert.equal(result.dispatched, 1);
  assert.deepEqual(sent, ["ingest:one"]);
  assert.equal(db.items.get("ingest:one")!.dispatchState.S, "DISPATCHED");
});

test("an expired worker cannot defer its claim even before another worker reclaims it", async () => {
  const db = new FakeDynamo(); db.seed(itemFor()); let now = 100;
  const store = storeFor(db, () => now, () => "expired-token");
  const claim = await store.claim("ingest:one", 10);
  now = 110;
  await assert.rejects(() => store.defer(claim!, { message: "late failure" }), /conditional/i);
  assert.equal(db.items.get("ingest:one")!.dispatchState.S, "DISPATCHING");
  assert.equal(db.items.get("ingest:one")!.pendingDueAtMs.N, "110");
});

test("backoff respects the due boundary and stale index entries are harmless", async () => {
  const db = new FakeDynamo(); db.seed(itemFor()); let now = 100;
  const store = storeFor(db, () => now);
  const claim = await store.claim("ingest:one", 10); await store.defer(claim!, { message: "temporary" });
  assert.equal(await store.claim("ingest:one", 10), null);
  now = 110; assert.ok(await store.claim("ingest:one", 10));
  const stale = db.items.get("ingest:one")!; stale.dispatchState = { S: "DISPATCHED" }; stale.pendingShard = { S: "00" }; stale.pendingDueAtMs = { N: "0" };
  const page = await store.listDue("00", 10);
  if (page.eventIds.includes("ingest:one")) assert.equal(await store.claim("ingest:one", 10), null);
});

test("repair is bounded per shard and makes stable progress with cursors", async () => {
  const db = new FakeDynamo(); let now = 100;
  const sameShard: string[] = [];
  for (let i = 0; sameShard.length < 3 && i < 1000; i++) {
    const id = `repair:${i}`;
    if (shardFor(id) === "00") sameShard.push(id);
  }
  assert.equal(sameShard.length, 3);
  for (const id of sameShard) db.seed(itemFor(id));
  const store = storeFor(db, () => now);
  const delivered: string[] = [];
  const result = await runOutboxRepair({ store, sender: { async send(e) { delivered.push(e.eventId); } }, shardCount: 16, pageSize: 1,
    maxPagesPerShard: 1, leaseMs: 10, kind: "INGEST_SUBMISSION" });
  assert.ok(result.examined <= 16); assert.equal(delivered.length, 1);
  // Every bounded invocation scans every shard, so later runs continue instead of starving higher shards.
  now = 101;
  await runOutboxRepair({ store, sender: { async send(e) { delivered.push(e.eventId); } }, shardCount: 16, pageSize: 10,
    maxPagesPerShard: 2, leaseMs: 10, kind: "INGEST_SUBMISSION" });
  assert.equal(new Set(delivered).size, sameShard.length);
});

test("legacy rows are paginated and conditionally backfilled without changing their key", async () => {
  const db = new FakeDynamo();
  const legacy = { outboxId: { S: "legacy-key" }, kind: { S: "INGEST_SUBMISSION" }, submissionId: { S: "legacy-sub" }, jobId: { S: "legacy-job" }, createdAtMs: { N: "42" } };
  db.seed(legacy);
  const result = await backfillLegacyOutbox({ client: db, table, pageSize: 1, maxPages: 1 });
  assert.equal(result.updated, 1); assert.equal(legacy.outboxId.S, "legacy-key");
  const migrated = db.items.get("legacy-key")!;
  assert.equal(migrated.dispatchState.S, "PENDING"); assert.equal(migrated.generation.S, "0");
  assert.equal(JSON.parse(migrated.payloadJson.S).eventId, "legacy-key");
});

test("unknown envelopes are failed for operator review and stream reports partial failures", async () => {
  const db = new FakeDynamo(); const unknown = itemFor("unknown"); unknown.payloadJson = { S: JSON.stringify({ version: 2, eventId: "unknown", kind: "FUTURE" }) }; db.seed(unknown);
  db.seed(itemFor("good"));
  const store = storeFor(db, () => 100);
  const handler = await createOutboxStreamHandler({ store, sender: { async send() {} }, leaseMs: 10 });
  const response = await handler({ Records: [
    { eventName: "MODIFY", dynamodb: { SequenceNumber: "0", NewImage: { eventId: { S: "good" } } } },
    { eventName: "INSERT", dynamodb: { SequenceNumber: "1", NewImage: { eventId: { S: "unknown" } } } },
    { eventName: "INSERT", dynamodb: { SequenceNumber: "2", NewImage: { eventId: { S: "good" } } } },
    { eventName: "INSERT", dynamodb: { SequenceNumber: "3", NewImage: {} } },
  ] });
  assert.deepEqual(response.batchItemFailures, [{ itemIdentifier: "1" }, { itemIdentifier: "3" }]);
  assert.equal(db.items.get("unknown")!.dispatchState.S, "FAILED");
  assert.equal(db.items.get("good")!.dispatchState.S, "DISPATCHED");
});

test("READY_INTERVAL stream records are left pending and unmodified", async () => {
  const db = new FakeDynamo(); const ready = itemFor("ready:one");
  const originalShard = ready.pendingShard.S;
  ready.kind = { S: "READY_INTERVAL" };
  ready.payloadJson = { S: JSON.stringify({ version: 1, eventId: "ready:one", kind: "READY_INTERVAL", readyId: "r", revision: "1", campaignShard: "c", readyKey: "00000000000000000001" }) };
  db.seed(ready);
  const store = storeFor(db, () => 100); let sent = 0;
  const handler = await createOutboxStreamHandler({ store, sender: { async send() { sent++; } }, leaseMs: 10 });
  await handler({ Records: [{ eventName: "INSERT", dynamodb: { SequenceNumber: "1", NewImage: { eventId: { S: "ready:one" }, kind: { S: "READY_INTERVAL" } } } }] });
  assert.equal(sent, 0);
  assert.equal(db.items.get("ready:one")!.dispatchState.S, "PENDING");
  assert.equal(db.items.get("ready:one")!.pendingShard.S, originalShard);
});

test("SQS sender uses configured trusted queue URL and versioned stable event body", async () => {
  const commands: SendMessageCommand[] = [];
  const { SqsOutboxSender } = await import("./dynamo-outbox.ts");
  const sender = new SqsOutboxSender({ async send(c) { assert.ok(c instanceof SendMessageCommand); commands.push(c); } }, "https://sqs.example.test/queue");
  await sender.send(envelope());
  assert.equal(commands[0].input.QueueUrl, "https://sqs.example.test/queue");
  assert.equal(JSON.parse(commands[0].input.MessageBody!).eventId, "ingest:one");
  const routed: SendMessageCommand[] = [];
  const multi = new SqsOutboxSender({ async send(c) { assert.ok(c instanceof SendMessageCommand); routed.push(c); } }, {
    INGEST_SUBMISSION: "https://sqs.example.test/ingest", EXPAND_VERIFICATION_PLAN: "https://sqs.example.test/plans",
    RUN_WINNER_REPLAY: "https://sqs.example.test/replays",
    READY_INTERVAL: "https://sqs.example.test/ready",
  });
  await multi.send({ version: 1, eventId: "plan:verify:a", kind: "EXPAND_VERIFICATION_PLAN", planId: "verify:a" });
  await multi.send({ version: 1, eventId: "replay:hash", kind: "RUN_WINNER_REPLAY", replayId: "hash" });
  const ready = { version: 1 as const, eventId: "ready:campaign#00:0:0", kind: "READY_INTERVAL" as const, readyId: "campaign#00:0:0",
    revision: "0", campaignShard: "campaign#00", readyKey: "00000000000000000000" };
  await multi.send(ready);
  assert.deepEqual(routed.map(command => command.input.QueueUrl), ["https://sqs.example.test/plans", "https://sqs.example.test/replays", "https://sqs.example.test/ready"]);
  assert.deepEqual(JSON.parse(routed[2].input.MessageBody!), ready);
});
