import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { GetItemCommand, QueryCommand, TransactWriteItemsCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { canonicalUnitResultBytes, type AssignedInterval, type CanonicalUnitResult } from "../../shared/domain.ts";
import { DynamoIngestionStore, type DynamoIngestionTables } from "./dynamo-ingestion-store.ts";
import { createSqsIngestionHandler, createSqsVerificationPlanHandler } from "./sqs-ingestion-handler.ts";

const tables: DynamoIngestionTables = { runs: "runs", jobs: "jobs", receipts: "receipts", reportedCoverage: "coverage", verificationPlans: "plans", verificationClaims: "claims", replayJobs: "replays", outbox: "outbox" };
const startId = "18446744073709551613", endId = "18446744073709551616";
const assignment: AssignedInterval = { protocolVersion: 1, kind: "assigned-interval", jobId: "job-a", campaignId: "campaign-a", runId: "run-a", length: 16,
  interval: { startId, endId }, lease: { generation: "7", token: "secret-token", expiresAt: "2027-01-01T00:00:20.000Z" },
  evaluator: { semanticsRevision: "machine-v1", buildId: "build-a" } };
const result: CanonicalUnitResult = { protocolVersion: 1, kind: "unit-result", jobId: assignment.jobId, campaignId: assignment.campaignId,
  runId: assignment.runId, length: assignment.length, interval: assignment.interval, leaseGeneration: "7", evaluator: assignment.evaluator,
  outcomes: { halted: "3", cycled: "0", pruned: "0", errors: "0" }, bestScore: "2",
  winners: [{ id: startId, score: "2" }, { id: (BigInt(startId) + 1n).toString(), score: "2" }, { id: (BigInt(startId) + 2n).toString(), score: "2" }],
  validation: { report: "reported", winnerReplay: "pending", assurance: "unselected" } };
const contentHash = createHash("sha256").update(canonicalUnitResultBytes(result), "utf8").digest("hex");
const key = (table: string, item: Record<string, any>) => {
  const [name, value] = Object.entries(item).find(([_, v]) => v && typeof v === "object" && "S" in v)!;
  return `${table}\0${name}\0${value.S}`;
};
class FakeDynamo {
  items = new Map<string, Record<string, any>>();
  transactions: TransactWriteItemsCommand[] = [];
  ambiguous = false;
  cancelTransactions = 0;
  now = 50_000;
  async send(command: unknown): Promise<any> {
    if (command instanceof GetItemCommand) {
      const entry = Object.entries(command.input.Key as any)[0];
      const found = this.items.get(`${command.input.TableName}\0${entry[0]}\0${entry[1].S}`);
      return found ? { Item: structuredClone(found) } : {};
    }
    if (command instanceof UpdateItemCommand) {
      const input = command.input as any;
      const k = key(input.TableName, input.Key), item = this.items.get(k);
      if (!item) throw Object.assign(new Error("missing item"), { name: "ConditionalCheckFailedException" });
      const names = input.ExpressionAttributeNames, values = input.ExpressionAttributeValues;
      const read = (name: string) => item[names[name]];
      if (input.ConditionExpression.includes("#generation = :old") && (read("#generation")?.S !== values[":old"].S || Number(read("#due")?.N) > Number(values[":now"].N) ||
          !(read("#state")?.S === values[":pending"].S || (read("#state")?.S === values[":expanding"].S && Number(read("#lease")?.N) <= Number(values[":now"].N)))))
        throw Object.assign(new Error("conditional"), { name: "ConditionalCheckFailedException" });
      item[names["#state"]] = values[":expanding"]; item[names["#generation"]] = values[":generation"];
      item[names["#token"]] = values[":token"]; item[names["#lease"]] = values[":lease"]; item[names["#pendingDue"]] = values[":lease"];
      return {};
    }
    if (command instanceof QueryCommand) {
      const input = command.input as any, names = input.ExpressionAttributeNames, values = input.ExpressionAttributeValues;
      const table = input.TableName, shardName = names["#shard"], dueName = names["#due"];
      const rows = [...this.items.entries()].filter(([k, item]) => k.startsWith(`${table}\0`) && item[shardName]?.S === values[":shard"].S &&
        Number(item[dueName]?.N) <= Number(values[":now"].N) && item[names["#state"]]?.S !== values[":complete"].S)
        .map(([, item]) => item).slice(0, input.Limit);
      return { Items: structuredClone(rows), LastEvaluatedKey: undefined };
    }
    assert.ok(command instanceof TransactWriteItemsCommand);
    this.transactions.push(command);
    if (this.cancelTransactions > 0) {
      this.cancelTransactions--;
      throw Object.assign(new Error("simulated all-or-nothing transaction cancellation"), { name: "TransactionCanceledException" });
    }
    const actions = command.input.TransactItems ?? [];
    const nextItems = new Map([...this.items].map(([k, v]) => [k, structuredClone(v)]));
    for (const action of actions) {
      const spec = "Update" in action ? action.Update! : action.Put!;
      if ("Update" in action) {
        const k = key(spec.TableName!, spec.Key as any), item = nextItems.get(k);
        assert.ok(item, `expected existing item ${k}`);
        const values = spec.ExpressionAttributeValues as any;
        const names = spec.ExpressionAttributeNames as any;
        if (spec.UpdateExpression?.startsWith("ADD #pendingIngestion")) {
          assert.ok(Number(item.pendingIngestionCount.N) > 0, "only a pending receipt decrements the counter");
          item.pendingIngestionCount = { N: String(Number(item.pendingIngestionCount.N) + Number(values[":minusOne"].N)) };
          continue;
        }
        const condition = spec.ConditionExpression ?? "";
        if (condition.includes("#state = :submitted")) {
          assert.equal(item.state.S, values[":submitted"].S); assert.equal(item.runId.S, values[":runId"].S);
          assert.equal(item.generation.S, values[":generation"].S); assert.equal(item.revision.S, values[":revision"].S);
        }
        if (condition.includes("#state = :received")) {
          assert.equal(item.state.S, values[":received"].S); assert.equal(item.jobId.S, values[":jobId"].S);
          assert.equal(item.generation.S, values[":generation"].S); assert.equal(item.contentHash.S, values[":contentHash"].S);
        }
        if (condition.includes("#cursor = :current")) {
          assert.equal(item.nextWinnerIndex.N, values[":current"].N); assert.equal(item.winnerCount.N, values[":total"].N);
          assert.equal(item.generation.S, values[":generation"].S); assert.equal(item.revision.S, values[":revision"].S);
          assert.equal(item.executionToken.S, values[":token"].S); assert.ok(Number(item.executionLeaseUntilMs.N) > Number(values[":now"].N));
          assert.equal(item.contentHash.S, values[":contentHash"].S);
        }
        if (values[":reported"]) item[names["#state"]] = values[":reported"];
        if (values[":nextRevision"]) item[names["#revision"]] = values[":nextRevision"];
        if (values[":now"] && names["#ingestedAtMs"]) item[names["#ingestedAtMs"]] = values[":now"];
        if (values[":next"]) {
          item[names["#cursor"]] = values[":next"]; item[names["#state"]] = values[":state"]; item[names["#updated"]] = values[":now"];
          item[names["#revision"]] = values[":nextRevision"]; item[names["#due"]] = values[":due"]; item[names["#pendingDue"]] = values[":due"];
          delete item[names["#token"]]; delete item[names["#lease"]];
        }
      } else {
        const k = key(spec.TableName!, spec.Item as any);
        if (nextItems.has(k)) throw Object.assign(new Error(`conditional duplicate put ${k}`), { name: "TransactionCanceledException" });
        const keyName = Object.keys(spec.Item as any).find(name => spec.ConditionExpression?.includes(name));
        if (keyName) assert.equal(nextItems.has(k), false, `condition attribute_not_exists(${keyName})`);
        nextItems.set(k, structuredClone(spec.Item as any));
      }
    }
    this.items = nextItems;
    if (this.ambiguous) { this.ambiguous = false; throw Object.assign(new Error("commit response lost"), { name: "TimeoutError" }); }
    return {};
  }
  seed(table: string, item: Record<string, any>) { this.items.set(key(table, item), structuredClone(item)); }
}
function fixture() {
  const client = new FakeDynamo();
  client.seed(tables.runs, { runId: { S: "run-a" }, pendingIngestionCount: { N: "1" } });
  client.seed(tables.jobs, { jobId: { S: "job-a" }, runId: { S: "run-a" }, campaignId: { S: "campaign-a" }, length: { S: "16" },
    startId: { S: startId }, endId: { S: endId }, state: { S: "SUBMITTED" }, generation: { S: "7" }, leaseToken: { S: "secret-token" },
    leaseExpiresAtMs: { N: String(Date.parse(assignment.lease.expiresAt)) }, semanticsRevision: { S: "machine-v1" }, buildId: { S: "build-a" }, revision: { S: "4" } });
  client.seed(tables.receipts, { submissionId: { S: "sub-a" }, jobId: { S: "job-a" }, generation: { S: "7" }, state: { S: "RECEIVED" },
    contentHash: { S: contentHash }, resultJson: { S: JSON.stringify(result) } });
  return { client, store: new DynamoIngestionStore({ client, tables, verificationPlanPendingIndex: "plan-pending", clock: () => client.now, token: () => "token-a" }), command: { eventId: "ingest:sub-a", submissionId: "sub-a", jobId: "job-a" } };
}

test("acceptance records reported coverage and one pending plan in a constant-size transaction", async () => {
  const f = fixture();
  const accepted = await f.store.accept(f.command);
  assert.deepEqual(accepted, { submissionId: "sub-a", jobId: "job-a", reported: true, assurance: "unselected", verificationPlanId: "verify:sub-a", winnerCount: 3 });
  const tx = f.client.transactions[0].input.TransactItems!;
  assert.equal(tx.length, 6);
  assert.equal(f.client.items.get("jobs\0jobId\0job-a")!.state.S, "REPORTED");
  assert.equal(f.client.items.get("receipts\0submissionId\0sub-a")!.state.S, "REPORTED");
  assert.equal(f.client.items.get("coverage\0jobId\0job-a")!.startId.S, startId);
  assert.equal(f.client.items.get("coverage\0jobId\0job-a")!.endId.S, endId);
  assert.equal(f.client.items.get("coverage\0jobId\0job-a")!.assurance.S, "unselected");
  assert.equal(f.client.items.get("plans\0planId\0verify:sub-a")!.nextWinnerIndex.N, "0");
  assert.equal(f.client.items.get("outbox\0outboxId\0plan:verify:sub-a")!.kind.S, "EXPAND_VERIFICATION_PLAN");
  assert.equal(f.client.items.get("runs\0runId\0run-a")!.pendingIngestionCount.N, "0");
  assert.equal(f.client.items.get("claims\0claimId\0sub-a:0"), undefined);
});

test("ambiguous acceptance response and competing consumer resolve idempotently", async () => {
  const f = fixture(); f.client.ambiguous = true;
  assert.equal((await f.store.accept(f.command)).reported, true);
  assert.equal((await f.store.accept(f.command)).winnerCount, 3);
  assert.equal(f.client.transactions.length, 1);
  assert.equal(f.client.items.get("runs\0runId\0run-a")!.pendingIngestionCount.N, "0", "duplicate acceptance does not decrement again");
});

test("acceptance cancellation leaves receipt state, coverage, plan, and planning event unchanged", async () => {
  const f = fixture();
  f.client.seed(tables.outbox, { outboxId: { S: "plan:verify:sub-a" }, eventId: { S: "plan:verify:sub-a" }, kind: { S: "EXPAND_VERIFICATION_PLAN" } });
  await assert.rejects(() => f.store.accept(f.command), /acceptance/i);
  assert.equal(f.client.items.get("jobs\0jobId\0job-a")!.state.S, "SUBMITTED");
  assert.equal(f.client.items.get("receipts\0submissionId\0sub-a")!.state.S, "RECEIVED");
  assert.equal(f.client.items.has("coverage\0jobId\0job-a"), false);
  assert.equal(f.client.items.has("plans\0planId\0verify:sub-a"), false);
});

test("changed generation and changed canonical hash are rejected before acceptance", async () => {
  const stale = fixture(); stale.client.items.get("jobs\0jobId\0job-a")!.generation = { S: "8" };
  await assert.rejects(() => stale.store.accept(stale.command), /generation/i);
  assert.equal(stale.client.transactions.length, 0);
  const corrupt = fixture(); corrupt.client.items.get("receipts\0submissionId\0sub-a")!.contentHash = { S: "0".repeat(64) };
  await assert.rejects(() => corrupt.store.accept(corrupt.command), /hash/i);
  assert.equal(corrupt.client.transactions.length, 0);
});

test("winner expansion advances a durable cursor in bounded slices and preserves decimal IDs", async () => {
  const f = fixture(); await f.store.accept(f.command);
  const claim = await f.store.claimVerificationPlan("verify:sub-a", 10_000);
  assert.ok(claim);
  assert.equal(await f.store.claimVerificationPlan("verify:sub-a", 10_000), null, "a live planner lease fences overlapping work");
  f.client.ambiguous = true;
  const first = await f.store.expandVerificationPlan(claim, 2);
  assert.deepEqual(first, { planId: "verify:sub-a", fromIndex: 0, nextIndex: 2, totalWinners: 3, complete: false });
  assert.equal(f.client.transactions[1].input.TransactItems?.length, 7, "two claims, two replay jobs, two ready events, and one cursor update");
  assert.equal(f.client.items.get("claims\0claimId\0sub-a:0")!.candidateId.S, startId);
  assert.equal(f.client.items.size, 5 + 7);
  assert.equal([...f.client.items.keys()].filter(k => k.startsWith("replays\0replayId\0")).length, 2);
  const nextClaim = await f.store.claimVerificationPlan("verify:sub-a", 10_000);
  assert.ok(nextClaim);
  const last = await f.store.expandVerificationPlan(nextClaim, 2);
  assert.equal(last.complete, true);
  assert.equal(last.nextIndex, 3);
  assert.equal(f.client.items.get("claims\0claimId\0sub-a:2")!.candidateId.S, (BigInt(startId) + 2n).toString());
  assert.equal(await f.store.claimVerificationPlan("verify:sub-a", 10_000), null);
});

test("pending plan index recovers a lost notification and an expired lease fences its old worker", async () => {
  const f = fixture(); await f.store.accept(f.command);
  assert.deepEqual((await f.store.listDueVerificationPlans("00", 20)).planIds, []);
  const plan = f.client.items.get("plans\0planId\0verify:sub-a")!;
  const shard = plan.pendingShard.S;
  assert.deepEqual((await f.store.listDueVerificationPlans(shard, 20)).planIds, ["verify:sub-a"]);
  const old = await f.store.claimVerificationPlan("verify:sub-a", 1);
  assert.ok(old);
  f.client.now++;
  const fresh = await f.store.claimVerificationPlan("verify:sub-a", 1_000);
  assert.ok(fresh); assert.equal(fresh.generation, "2");
  await assert.rejects(() => f.store.expandVerificationPlan(old, 1), /stale/i);
  assert.equal((await f.store.expandVerificationPlan(fresh, 1)).nextIndex, 1);
});

test("separate reports share one deterministic replay job without overwriting terminal evidence", async () => {
  const f = fixture(); await f.store.accept(f.command);
  const firstClaim = await f.store.claimVerificationPlan("verify:sub-a", 10_000);
  assert.ok(firstClaim); await f.store.expandVerificationPlan(firstClaim, 1);
  const replayEntry = [...f.client.items.entries()].find(([key]) => key.startsWith("replays\0replayId\0"));
  assert.ok(replayEntry);
  replayEntry[1].state = { S: "REPLAYED" }; replayEntry[1].checkpointPointer = { S: "trusted://checkpoint" }; replayEntry[1].checkpointRevision = { S: "9" };
  const secondResult: CanonicalUnitResult = { ...result, jobId: "job-b", runId: "run-b", winners: [result.winners[0]] };
  const secondHash = createHash("sha256").update(canonicalUnitResultBytes(secondResult), "utf8").digest("hex");
  f.client.seed(tables.jobs, { jobId: { S: "job-b" }, runId: { S: "run-b" }, campaignId: { S: "campaign-a" }, length: { S: "16" },
    startId: { S: startId }, endId: { S: endId }, state: { S: "SUBMITTED" }, generation: { S: "7" }, leaseToken: { S: "secret-token" },
    leaseExpiresAtMs: { N: String(Date.parse(assignment.lease.expiresAt)) }, semanticsRevision: { S: "machine-v1" }, buildId: { S: "build-a" }, revision: { S: "0" } });
  f.client.seed(tables.runs, { runId: { S: "run-b" }, pendingIngestionCount: { N: "1" } });
  f.client.seed(tables.receipts, { submissionId: { S: "sub-b" }, jobId: { S: "job-b" }, generation: { S: "7" }, state: { S: "RECEIVED" },
    contentHash: { S: secondHash }, resultJson: { S: JSON.stringify(secondResult) } });
  const secondCommand = { eventId: "ingest:sub-b", submissionId: "sub-b", jobId: "job-b" };
  await f.store.accept(secondCommand);
  const secondClaim = await f.store.claimVerificationPlan("verify:sub-b", 10_000);
  assert.ok(secondClaim); await f.store.expandVerificationPlan(secondClaim, 20);
  assert.equal([...f.client.items.keys()].filter(key => key.startsWith("replays\0replayId\0")).length, 1);
  const shared = f.client.items.get(replayEntry[0])!;
  assert.equal(shared.state.S, "REPLAYED"); assert.equal(shared.checkpointPointer.S, "trusted://checkpoint"); assert.equal(shared.checkpointRevision.S, "9");
  assert.equal([...f.client.items.keys()].filter(key => key.startsWith("claims\0claimId\0")).length, 2);
});

test("large tie sets paginate in twenty-winner transactions and resume from the durable cursor", async () => {
  const f = fixture();
  const largeStart = "1000";
  const largeResult: CanonicalUnitResult = { ...result, interval: { startId: largeStart, endId: (BigInt(largeStart) + 25n).toString() },
    outcomes: { halted: "25", cycled: "0", pruned: "0", errors: "0" },
    winners: Array.from({ length: 25 }, (_, index) => ({ id: (BigInt(largeStart) + BigInt(index)).toString(), score: "2" })) };
  const largeHash = createHash("sha256").update(canonicalUnitResultBytes(largeResult), "utf8").digest("hex");
  f.client.items.get("jobs\0jobId\0job-a")!.startId = { S: largeStart };
  f.client.items.get("jobs\0jobId\0job-a")!.endId = { S: largeResult.interval.endId };
  const receipt = f.client.items.get("receipts\0submissionId\0sub-a")!;
  receipt.contentHash = { S: largeHash }; receipt.resultJson = { S: JSON.stringify(largeResult) };
  await f.store.accept(f.command);
  const claim = await f.store.claimVerificationPlan("verify:sub-a", 10_000);
  assert.ok(claim);
  const first = await f.store.expandVerificationPlan(claim, 20);
  assert.deepEqual([first.fromIndex, first.nextIndex, first.complete], [0, 20, false]);
  assert.equal(f.client.transactions.at(-1)!.input.TransactItems!.length, 61);
  const resumed = await f.store.claimVerificationPlan("verify:sub-a", 10_000);
  assert.ok(resumed);
  const last = await f.store.expandVerificationPlan(resumed, 20);
  assert.deepEqual([last.fromIndex, last.nextIndex, last.complete], [20, 25, true]);
  assert.equal([...f.client.items.keys()].filter(key => key.startsWith("claims\0claimId\0")).length, 25);
  assert.equal([...f.client.items.keys()].filter(key => key.startsWith("replays\0replayId\0")).length, 25);
});

test("failed page transactions publish no claims, replay jobs, notifications, or cursor movement", async () => {
  const f = fixture(); await f.store.accept(f.command);
  const claim = await f.store.claimVerificationPlan("verify:sub-a", 10_000);
  assert.ok(claim);
  f.client.cancelTransactions = 3;
  await assert.rejects(() => f.store.expandVerificationPlan(claim, 2), /transaction cancellation/i);
  assert.equal(f.client.items.get("plans\0planId\0verify:sub-a")!.nextWinnerIndex.N, "0");
  assert.equal([...f.client.items.keys()].filter(key => key.startsWith("claims\0claimId\0")).length, 0);
  assert.equal([...f.client.items.keys()].filter(key => key.startsWith("replays\0replayId\0")).length, 0);
  assert.equal([...f.client.items.keys()].filter(key => key.startsWith("outbox\0outboxId\0replay:")).length, 0);
});

test("SQS handler acknowledges accepted records and returns malformed or stale references for retry", async () => {
  const f = fixture(); const handler = createSqsIngestionHandler(f.store);
  const response = await handler({ Records: [
    { messageId: "good", body: JSON.stringify({ version: 1, ...f.command, kind: "INGEST_SUBMISSION" }) },
    { messageId: "bad", body: "not json" },
    { messageId: "missing", body: JSON.stringify({ version: 1, eventId: "ingest:missing", kind: "INGEST_SUBMISSION", submissionId: "missing", jobId: "missing" }) },
  ] });
  assert.deepEqual(response, { batchItemFailures: [{ itemIdentifier: "bad" }, { itemIdentifier: "missing" }] });
  await assert.rejects(() => handler({ Records: [{ body: "{}" }] }), /messageId/i);
});

test("planner SQS handler consumes trusted plan events one bounded page at a time", async () => {
  const calls: string[] = [];
  const planner = {
    async claimVerificationPlan(planId: string) { calls.push(`claim:${planId}`); return { planId, generation: "1", token: "t", leaseUntilMs: 9,
      contentHash, semanticsRevision: "machine-v1", evaluatorBuildId: "build-a" }; },
    async expandVerificationPlan(claim: { planId: string }, limit: number) { calls.push(`expand:${claim.planId}:${limit}`); return { planId: claim.planId, fromIndex: 0, nextIndex: 1, totalWinners: 1, complete: true }; },
    async listDueVerificationPlans() { return { planIds: [] }; },
  };
  const handler = createSqsVerificationPlanHandler(planner, { leaseMs: 100, pageSize: 1 });
  const response = await handler({ Records: [{ messageId: "plan-message", body: JSON.stringify({ version: 1, eventId: "plan:verify:sub-a", kind: "EXPAND_VERIFICATION_PLAN", planId: "verify:sub-a" }) }] });
  assert.deepEqual(response, { batchItemFailures: [] });
  assert.deepEqual(calls, ["claim:verify:sub-a", "expand:verify:sub-a:1"]);
});
