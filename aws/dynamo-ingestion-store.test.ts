import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { GetItemCommand, TransactWriteItemsCommand } from "@aws-sdk/client-dynamodb";
import { canonicalUnitResultBytes, type AssignedInterval, type CanonicalUnitResult } from "../shared/domain.ts";
import { DynamoIngestionStore, type DynamoIngestionTables } from "./dynamo-ingestion-store.ts";
import { createSqsIngestionHandler } from "./sqs-ingestion-handler.ts";

const tables: DynamoIngestionTables = { jobs: "jobs", receipts: "receipts", reportedCoverage: "coverage", verificationPlans: "plans", verificationClaims: "claims" };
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
  async send(command: unknown): Promise<any> {
    if (command instanceof GetItemCommand) {
      const entry = Object.entries(command.input.Key as any)[0];
      const found = this.items.get(`${command.input.TableName}\0${entry[0]}\0${entry[1].S}`);
      return found ? { Item: structuredClone(found) } : {};
    }
    assert.ok(command instanceof TransactWriteItemsCommand);
    this.transactions.push(command);
    const actions = command.input.TransactItems ?? [];
    for (const action of actions) {
      const spec = "Update" in action ? action.Update! : action.Put!;
      if ("Update" in action) {
        const k = key(spec.TableName!, spec.Key as any), item = this.items.get(k);
        assert.ok(item, `expected existing item ${k}`);
        const values = spec.ExpressionAttributeValues as any;
        const names = spec.ExpressionAttributeNames as any;
        if (spec.ConditionExpression?.includes("#state = :submitted")) assert.equal(item.state.S, values[":submitted"].S);
        if (spec.ConditionExpression?.includes("#state = :received")) assert.equal(item.state.S, values[":received"].S);
        if (spec.ConditionExpression?.includes("#cursor = :current")) assert.equal(item.nextWinnerIndex.N, values[":current"].N);
        if (values[":reported"]) item[names["#state"]] = values[":reported"];
        if (values[":nextRevision"]) item[names["#revision"]] = values[":nextRevision"];
        if (values[":now"] && names["#ingestedAtMs"]) item[names["#ingestedAtMs"]] = values[":now"];
        if (values[":next"]) {
          item[names["#cursor"]] = values[":next"]; item[names["#state"]] = values[":state"]; item[names["#updated"]] = values[":now"];
        }
      } else {
        const k = key(spec.TableName!, spec.Item as any);
        assert.equal(this.items.has(k), false, `duplicate put ${k}`);
        this.items.set(k, structuredClone(spec.Item as any));
      }
    }
    if (this.ambiguous) { this.ambiguous = false; throw Object.assign(new Error("commit response lost"), { name: "TimeoutError" }); }
    return {};
  }
  seed(table: string, item: Record<string, any>) { this.items.set(key(table, item), structuredClone(item)); }
}
function fixture() {
  const client = new FakeDynamo();
  client.seed(tables.jobs, { jobId: { S: "job-a" }, runId: { S: "run-a" }, campaignId: { S: "campaign-a" }, length: { S: "16" },
    startId: { S: startId }, endId: { S: endId }, state: { S: "SUBMITTED" }, generation: { S: "7" }, leaseToken: { S: "secret-token" },
    leaseExpiresAtMs: { N: String(Date.parse(assignment.lease.expiresAt)) }, semanticsRevision: { S: "machine-v1" }, buildId: { S: "build-a" }, revision: { S: "4" } });
  client.seed(tables.receipts, { submissionId: { S: "sub-a" }, jobId: { S: "job-a" }, generation: { S: "7" }, state: { S: "RECEIVED" },
    contentHash: { S: contentHash }, resultJson: { S: JSON.stringify(result) } });
  return { client, store: new DynamoIngestionStore({ client, tables, clock: () => 50_000 }), command: { eventId: "ingest:sub-a", submissionId: "sub-a", jobId: "job-a" } };
}

test("acceptance records reported coverage and one pending plan in a constant-size transaction", async () => {
  const f = fixture();
  const accepted = await f.store.accept(f.command);
  assert.deepEqual(accepted, { submissionId: "sub-a", jobId: "job-a", reported: true, assurance: "unselected", verificationPlanId: "verify:sub-a", winnerCount: 3 });
  const tx = f.client.transactions[0].input.TransactItems!;
  assert.equal(tx.length, 4);
  assert.equal(f.client.items.get("jobs\0jobId\0job-a")!.state.S, "REPORTED");
  assert.equal(f.client.items.get("receipts\0submissionId\0sub-a")!.state.S, "REPORTED");
  assert.equal(f.client.items.get("coverage\0jobId\0job-a")!.startId.S, startId);
  assert.equal(f.client.items.get("coverage\0jobId\0job-a")!.endId.S, endId);
  assert.equal(f.client.items.get("coverage\0jobId\0job-a")!.assurance.S, "unselected");
  assert.equal(f.client.items.get("plans\0planId\0verify:sub-a")!.nextWinnerIndex.N, "0");
  assert.equal(f.client.items.get("claims\0claimId\0sub-a:0"), undefined);
});

test("ambiguous acceptance response and competing consumer resolve idempotently", async () => {
  const f = fixture(); f.client.ambiguous = true;
  assert.equal((await f.store.accept(f.command)).reported, true);
  assert.equal((await f.store.accept(f.command)).winnerCount, 3);
  assert.equal(f.client.transactions.length, 1);
  assert.equal(f.client.items.size, 4);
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
  const first = await f.store.expandVerificationPlan("verify:sub-a", 2);
  assert.deepEqual(first, { planId: "verify:sub-a", fromIndex: 0, nextIndex: 2, totalWinners: 3, complete: false });
  assert.equal(f.client.transactions[1].input.TransactItems?.length, 3, "two claim puts plus one cursor update");
  assert.equal(f.client.items.get("claims\0claimId\0sub-a:0")!.candidateId.S, startId);
  const last = await f.store.expandVerificationPlan("verify:sub-a", 2);
  assert.equal(last.complete, true);
  assert.equal(last.nextIndex, 3);
  assert.equal(f.client.items.get("claims\0claimId\0sub-a:2")!.candidateId.S, (BigInt(startId) + 2n).toString());
  assert.equal((await f.store.expandVerificationPlan("verify:sub-a", 2)).complete, true);
});

test("SQS handler acknowledges accepted records and returns malformed or stale references for retry", async () => {
  const f = fixture(); const handler = createSqsIngestionHandler(f.store);
  const response = await handler({ Records: [
    { messageId: "good", body: JSON.stringify({ version: 1, ...f.command, kind: "INGEST_SUBMISSION" }) },
    { messageId: "bad", body: "not json" },
    { messageId: "missing", body: JSON.stringify({ version: 1, eventId: "ingest:missing", kind: "INGEST_SUBMISSION", submissionId: "missing", jobId: "missing" }) },
  ] });
  assert.deepEqual(response, { batchItemFailures: [{ itemIdentifier: "bad" }, { itemIdentifier: "missing" }] });
});
