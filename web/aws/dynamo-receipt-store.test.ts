import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { GetItemCommand, TransactWriteItemsCommand } from "@aws-sdk/client-dynamodb";
import { canonicalUnitResultBytes, parseCanonicalUnitResult, type AssignedInterval, type CanonicalUnitResult } from "../../shared/domain.ts";
import { prepareReceiptCommand, type ReceiptCommand } from "../../coordinator/core/receipt-store.ts";
import { DynamoReceiptStore } from "./dynamo-receipt-store.ts";

const tables = { jobs: "jobs-test", runs: "runs-test", receipts: "receipts-test", outbox: "outbox-test" };
const startId = "18446744073709551614";
const endId = "18446744073709551616";
const assignment: AssignedInterval = {
  protocolVersion: 1, kind: "assigned-interval", jobId: "job-one", campaignId: "campaign-one", runId: "run-one", length: 16,
  interval: { startId, endId }, lease: { generation: "7", token: "opaque-lease-token", expiresAt: "2027-01-01T00:00:12.000Z" },
  evaluator: { semanticsRevision: "machine-v1", buildId: "build-a" },
};
const rawResult = {
  protocolVersion: 1, kind: "unit-result", jobId: assignment.jobId, campaignId: assignment.campaignId, runId: assignment.runId,
  length: assignment.length, interval: assignment.interval, leaseGeneration: assignment.lease.generation,
  evaluator: assignment.evaluator, outcomes: { halted: "0", cycled: "0", pruned: "2", errors: "0" },
  bestScore: null, winners: [],
};

function hash(result: CanonicalUnitResult, assigned: AssignedInterval): string {
  return createHash("sha256").update(canonicalUnitResultBytes(result), "utf8").digest("hex");
}
function command(ownerId = "guest-one", resultValue: unknown = rawResult): ReceiptCommand {
  const result = parseCanonicalUnitResult(resultValue, assignment);
  const { validation: _validation, ...wire } = result;
  return prepareReceiptCommand({ submissionId: "submission-one", ownerId, assignment, result: wire,
    contentHash: hash(result, assignment) }, hash);
}
const avs = (entry: Record<string, string>) => Object.fromEntries(Object.entries(entry).map(([key, value]) => [key, { S: value }]));
const runItem = () => ({ runId: { S: "run-one" }, ownerId: { S: "guest-one" }, state: { S: "ACTIVE" },
  outstandingUnits: { S: "1" }, outstandingCandidates: { S: "2" }, submittedCandidates: { S: "0" }, pendingIngestionCount: { N: "0" }, revision: { S: "0" } });
const jobItem = () => ({ jobId: { S: "job-one" }, runId: { S: "run-one" }, campaignId: { S: "campaign-one" }, length: { S: "16" },
  startId: { S: startId }, endId: { S: endId }, state: { S: "LEASED" }, generation: { S: "7" }, leaseToken: { S: "opaque-lease-token" },
  leaseExpiresAtMs: { N: "20000" }, semanticsRevision: { S: "machine-v1" }, buildId: { S: "build-a" }, revision: { S: "0" } });

class FakeDynamo {
  readonly items = new Map<string, Record<string, any>>();
  readonly transactions: TransactWriteItemsCommand[] = [];
  beforeTransaction?: (command: TransactWriteItemsCommand) => never | void;
  ambiguousAfterCommit = false;

  key(table: string, key: Record<string, { S?: string }>): string {
    const [name, value] = Object.entries(key)[0];
    return `${table}\0${name}\0${value.S}`;
  }
  seed(table: string, keyName: string, item: Record<string, any>): void {
    this.items.set(this.key(table, { [keyName]: item[keyName] }), structuredClone(item));
  }
  async send(input: unknown): Promise<any> {
    if (input instanceof GetItemCommand) {
      const item = this.items.get(this.key(input.input.TableName!, input.input.Key as any));
      return item ? { Item: structuredClone(item) } : {};
    }
    assert.ok(input instanceof TransactWriteItemsCommand);
    const transaction = input as TransactWriteItemsCommand;
    this.transactions.push(transaction);
    if (this.beforeTransaction) this.beforeTransaction(transaction);
    for (const action of transaction.input.TransactItems ?? []) {
      if ("Update" in action) {
        const update = action.Update!;
        const key = this.key(update.TableName!, update.Key as any);
        const item = structuredClone(this.items.get(key)!);
        const values = update.ExpressionAttributeValues!;
        item.revision = values[":nextRevision"];
        if (update.TableName === tables.jobs) item.state = values[":submitted"];
        else {
          item.outstandingUnits = values[":nextUnits"];
          item.outstandingCandidates = values[":nextOutstanding"];
          item.submittedCandidates = values[":nextSubmitted"];
          item.pendingIngestionCount = values[":nextPendingIngestion"];
        }
        this.items.set(key, item);
      } else if ("Put" in action) {
        const put = action.Put!;
        this.items.set(this.key(put.TableName!, put.Item as any), structuredClone(put.Item as any));
      }
    }
    if (this.ambiguousAfterCommit) {
      this.ambiguousAfterCommit = false;
      throw Object.assign(new Error("connection closed after commit"), { name: "TimeoutError" });
    }
    return {};
  }
}

function store(client: FakeDynamo) {
  client.seed(tables.jobs, "jobId", jobItem());
  client.seed(tables.runs, "runId", runItem());
  return new DynamoReceiptStore({ client, tables, clock: () => 10_000, maxRevisionRetries: 3 });
}

test("Dynamo transaction atomically submits the lease, decrements exact counters, and writes one receipt/outbox event", async () => {
  const client = new FakeDynamo();
  const receipts = store(client);
  const received = await receipts.receive(command());
  assert.equal(received.state, "received");
  assert.equal(received.validation, "pending");
  assert.equal(received.result.validation.assurance, "unselected");
  assert.equal(client.transactions.length, 1);
  const request = client.transactions[0].input;
  assert.equal(request.TransactItems?.length, 4);
  assert.ok(request.ClientRequestToken && request.ClientRequestToken.length <= 36);
  const actions = request.TransactItems!;
  const targets = actions.map(action => {
    const spec = "Update" in action ? action.Update! : action.Put!;
    return `${spec.TableName}:${Object.values(spec.Key ?? spec.Item ?? {}).map((entry: any) => entry.S ?? entry.N).join(":")}`;
  });
  assert.equal(new Set(targets).size, 4, "transaction actions target four distinct records");
  const jobUpdate = actions.find(action => "Update" in action && action.Update?.TableName === tables.jobs)!.Update!;
  const runUpdate = actions.find(action => "Update" in action && action.Update?.TableName === tables.runs)!.Update!;
  assert.match(jobUpdate.ConditionExpression!, /#generation = :generation/);
  assert.match(jobUpdate.ConditionExpression!, /#leaseToken = :leaseToken/);
  assert.match(jobUpdate.ConditionExpression!, /#leaseExpiresAtMs > :now/);
  assert.match(runUpdate.ConditionExpression!, /#ownerId = :ownerId/);
  assert.match(runUpdate.ConditionExpression!, /#expiresAtMs/);
  assert.equal(runUpdate.ExpressionAttributeValues![":nextOutstanding"].S, "0");
  assert.equal(runUpdate.ExpressionAttributeValues![":nextSubmitted"].S, "2");
  assert.equal(client.items.get(`${tables.runs}\0runId\0run-one`)!.outstandingCandidates.S, "0");
  assert.equal(client.items.get(`${tables.runs}\0runId\0run-one`)!.submittedCandidates.S, "2");
  assert.equal(client.items.get(`${tables.runs}\0runId\0run-one`)!.pendingIngestionCount.N, "1");
  const outbox = client.items.get(`${tables.outbox}\0outboxId\0ingest:submission-one`)!;
  assert.equal(outbox.kind.S, "INGEST_SUBMISSION");
  const envelope = JSON.parse(outbox.payloadJson.S);
  assert.deepEqual(envelope, { version: 1, eventId: "ingest:submission-one", kind: "INGEST_SUBMISSION", submissionId: "submission-one", jobId: "job-one" });
  assert.equal(outbox.dispatchState.S, "PENDING");
  assert.equal(outbox.generation.S, "0");
  assert.equal(outbox.failureCount.N, "0");
  assert.equal(outbox.dueAtMs.N, "10000");
  assert.ok(outbox.pendingShard.S);
  assert.equal(outbox.pendingDueAtMs.N, "10000");
  assert.equal(client.items.size, 4);
});

test("existing receipt lookup is idempotent after the run stops and conflicts remain rejected", async () => {
  const client = new FakeDynamo();
  const receipts = store(client);
  const first = await receipts.receive(command());
  client.items.get(`${tables.runs}\0runId\0run-one`)!.state = { S: "STOPPED" };
  assert.deepEqual(await receipts.receive(command()), first);
  await assert.rejects(async () => receipts.receive(command("guest-foreign")), /owner/i);
  const changed = { ...rawResult, outcomes: { halted: "2", cycled: "0", pruned: "0", errors: "0" }, bestScore: "1",
    winners: [{ id: startId, score: "1" }, { id: (BigInt(startId) + 1n).toString(), score: "1" }] };
  await assert.rejects(async () => receipts.receive(command("guest-one", changed)), /conflict/i);
  const alteredAssignment = { ...assignment, lease: { ...assignment.lease, token: "different-token" } };
  const alteredTokenCommand = prepareReceiptCommand({ submissionId: "submission-one", ownerId: "guest-one", assignment: alteredAssignment,
    result: rawResult, contentHash: command().contentHash }, hash);
  await assert.rejects(async () => receipts.receive(alteredTokenCommand), /conflict/i);
  assert.equal(client.transactions.length, 1);
});

test("a lost transaction response is reconciled by a strongly consistent receipt read", async () => {
  const client = new FakeDynamo();
  const receipts = store(client);
  client.ambiguousAfterCommit = true;
  const received = await receipts.receive(command());
  assert.equal(received.submissionId, "submission-one");
  assert.equal(client.transactions.length, 1);
});

test("a concurrent revision change is retried, but a stale generation is rejected", async () => {
  const client = new FakeDynamo();
  const receipts = store(client);
  client.beforeTransaction = () => {
    client.beforeTransaction = undefined;
    const run = client.items.get(`${tables.runs}\0runId\0run-one`)!;
    run.revision = { S: "1" };
    throw Object.assign(new Error("revision changed"), { name: "TransactionCanceledException" });
  };
  assert.equal((await receipts.receive(command())).state, "received");
  assert.equal(client.transactions.length, 2);

  const stale = new FakeDynamo();
  const staleStore = store(stale);
  stale.beforeTransaction = () => {
    stale.beforeTransaction = undefined;
    const job = stale.items.get(`${tables.jobs}\0jobId\0job-one`)!;
    job.generation = { S: "8" };
    throw Object.assign(new Error("generation changed"), { name: "TransactionCanceledException" });
  };
  await assert.rejects(async () => staleStore.receive(command()), /stale/i);
  assert.equal(stale.transactions.length, 1);
  assert.equal(stale.items.has(`${tables.receipts}\0submissionId\0submission-one`), false);
});
