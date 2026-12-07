import { createHash } from "node:crypto";
import { GetItemCommand, TransactWriteItemsCommand } from "@aws-sdk/client-dynamodb";
import { canonicalUnitResultBytes, parseAssignedInterval, parseCanonicalUnitResult, type AssignedInterval, type CanonicalUnitResult } from "../../shared/domain.ts";
import type { SubmissionReceipt } from "../../coordinator/core/contracts.ts";
import { prepareReceiptCommand, type ReceiptCommand, type ReceiptStore } from "../../coordinator/core/receipt-store.ts";

export interface DynamoReceiptTables {
  runs: string;
  jobs: string;
  receipts: string;
  outbox: string;
}

export interface DynamoReceiptStoreOptions {
  client: { send(command: unknown): Promise<any> };
  tables: DynamoReceiptTables;
  clock?: () => number;
  maxRevisionRetries?: number;
}

type Item = Record<string, { S?: string; N?: string; BOOL?: boolean; NULL?: boolean }>;
interface StoredReceipt { receipt: SubmissionReceipt; ownerId: string; leaseTokenHash: string; }

function s(value: string) { return { S: value }; }
function n(value: number) { return { N: String(value) }; }
function ingestionShard(submissionId: string): string {
  return String(createHash("sha256").update(`ingest:${submissionId}`, "utf8").digest()[0] % 16).padStart(2, "0");
}
function value(item: Item | undefined, key: string): string | undefined { return item?.[key]?.S; }
function numberValue(item: Item | undefined, key: string): number | undefined {
  const raw = item?.[key]?.N;
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new RangeError(`DynamoDB ${key} must be non-negative safe integer milliseconds`);
  return parsed;
}
function decimal(item: Item | undefined, key: string, fallback = "0"): bigint {
  const raw = value(item, key) ?? fallback;
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) throw new RangeError(`DynamoDB ${key} must be a canonical decimal string`);
  return BigInt(raw);
}
function pendingCount(item: Item): number {
  const raw = item.pendingIngestionCount?.N ?? "0";
  if (!/^(0|[1-9][0-9]*)$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new RangeError("DynamoDB pendingIngestionCount must be a non-negative safe integer number");
  return Number(raw);
}
function isoTime(milliseconds: number): string {
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) throw new RangeError("clock must return non-negative safe integer milliseconds");
  return new Date(milliseconds).toISOString();
}
function digest(result: CanonicalUnitResult, assignment: AssignedInterval): string {
  return createHash("sha256").update(canonicalUnitResultBytes(result), "utf8").digest("hex");
}
function transactionToken(command: ReceiptCommand, jobRevision: bigint, runRevision: bigint, receivedAt: string): string {
  return createHash("sha256").update([
    command.submissionId, command.contentHash, command.assignment.jobId,
    command.assignment.lease.generation, jobRevision.toString(), runRevision.toString(), receivedAt,
  ].join("\0"), "utf8").digest("hex").slice(0, 36);
}
function isTransactionConflict(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === "TransactionCanceledException" || name === "ConditionalCheckFailedException" || name === "TransactionConflictException";
}

export class DynamoReceiptStore implements ReceiptStore {
  readonly #client: DynamoReceiptStoreOptions["client"];
  readonly #tables: DynamoReceiptTables;
  readonly #clock: () => number;
  readonly #maxRevisionRetries: number;

  constructor(options: DynamoReceiptStoreOptions) {
    for (const [name, table] of Object.entries(options.tables)) {
      if (typeof table !== "string" || table.trim().length === 0) throw new TypeError(`${name} table name is required`);
    }
    if (new Set(Object.values(options.tables)).size !== 4)
      throw new RangeError("receipt transaction requires four distinct DynamoDB tables");
    this.#client = options.client;
    this.#tables = options.tables;
    this.#clock = options.clock ?? Date.now;
    this.#maxRevisionRetries = options.maxRevisionRetries ?? 3;
    if (!Number.isSafeInteger(this.#maxRevisionRetries) || this.#maxRevisionRetries < 1 || this.#maxRevisionRetries > 10)
      throw new RangeError("maxRevisionRetries must be between 1 and 10");
  }

  async receive(input: ReceiptCommand): Promise<SubmissionReceipt> {
    const { validation: _validation, ...workerResult } = input.result;
    const command = prepareReceiptCommand({ ...input, result: workerResult }, digest);
    const intervalWidth = BigInt(command.assignment.interval.endId) - BigInt(command.assignment.interval.startId);

    const prior = await this.#findReceipt(command.submissionId);
    if (prior) return this.#matchExisting(prior, command);

    for (let attempt = 0; attempt < this.#maxRevisionRetries; attempt++) {
      const now = this.#clock();
      const receipt = this.#receipt(command, isoTime(now));
      const state = await this.#readCurrent(command, now);
      if (state.receipt) return this.#matchExisting(state.receipt, command);
      const jobRevision = state.jobRevision;
      const runRevision = state.runRevision;
      const transaction = this.#transaction(command, receipt, state, intervalWidth, now);
      try {
        await this.#client.send(transaction);
        return receipt;
      } catch (error) {
        const after = await this.#findReceipt(command.submissionId).catch(() => undefined);
        if (after) return this.#matchExisting(after, command);
        if (!isTransactionConflict(error)) {
          // Retry only the exact same revision token once through normal bounded retries;
          // if no durable receipt appears, the caller can safely retry the same submission.
          if (attempt + 1 < this.#maxRevisionRetries) continue;
          throw error;
        }
        const latest = await this.#readCurrent(command, this.#clock());
        if (latest.receipt) return this.#matchExisting(latest.receipt, command);
        if (latest.jobRevision === jobRevision && latest.runRevision === runRevision)
          throw new RangeError("lease or run changed before receipt could be committed");
      }
    }
    throw new Error("receipt transaction exceeded its bounded revision retries");
  }

  async #findReceipt(submissionId: string): Promise<StoredReceipt | undefined> {
    const response = await this.#client.send(new GetItemCommand({
      TableName: this.#tables.receipts, Key: { submissionId: s(submissionId) }, ConsistentRead: true,
    }));
    const item = response.Item as Item | undefined;
    if (!item) return undefined;
    const resultJson = value(item, "resultJson");
    if (!resultJson) throw new Error("stored DynamoDB receipt has no resultJson");
    return { ownerId: value(item, "ownerId") ?? "", leaseTokenHash: value(item, "leaseTokenHash") ?? "", receipt: {
      submissionId: value(item, "submissionId") ?? submissionId,
      jobId: value(item, "jobId") ?? "",
      contentHash: value(item, "contentHash") ?? "",
      state: "received", validation: "pending", receivedAt: value(item, "receivedAt") ?? "",
      result: JSON.parse(resultJson) as CanonicalUnitResult,
    } };
  }

  async #readCurrent(command: ReceiptCommand, now: number) {
    const assignment = command.assignment;
    const [jobResponse, runResponse, existing] = await Promise.all([
      this.#client.send(new GetItemCommand({ TableName: this.#tables.jobs,
        Key: { jobId: s(assignment.jobId) }, ConsistentRead: true })),
      this.#client.send(new GetItemCommand({ TableName: this.#tables.runs,
        Key: { runId: s(assignment.runId) }, ConsistentRead: true })),
      this.#findReceipt(command.submissionId),
    ]);
    if (existing) return { receipt: existing, jobRevision: 0n, runRevision: 0n };
    const job = jobResponse.Item as Item | undefined;
    const run = runResponse.Item as Item | undefined;
    if (!job || !run) throw new RangeError("assigned job or run does not exist");
    this.#assertJob(command, job, now);
    this.#assertRun(command, run, now);
    const jobRevision = decimal(job, "revision");
    const runRevision = decimal(run, "revision");
    const outstandingUnits = decimal(run, "outstandingUnits");
    const outstandingCandidates = decimal(run, "outstandingCandidates");
    const submittedCandidates = decimal(run, "submittedCandidates");
    const currentPendingIngestionCount = pendingCount(run);
    if (currentPendingIngestionCount === Number.MAX_SAFE_INTEGER) throw new RangeError("pendingIngestionCount exceeds safe integer range");
    const intervalWidth = BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId);
    if (outstandingUnits < 1n || outstandingCandidates < intervalWidth)
      throw new RangeError("run reservation counters do not cover the assigned interval");
    return { job, run, jobRevision, runRevision, outstandingUnits, outstandingCandidates, submittedCandidates, currentPendingIngestionCount };
  }

  #assertJob(command: ReceiptCommand, job: Item, now: number): void {
    const a = command.assignment;
    if (value(job, "state") !== "LEASED" || value(job, "jobId") !== a.jobId || value(job, "runId") !== a.runId ||
        value(job, "campaignId") !== a.campaignId || value(job, "length") !== String(a.length) ||
        value(job, "startId") !== a.interval.startId || value(job, "endId") !== a.interval.endId ||
        value(job, "generation") !== a.lease.generation || value(job, "leaseToken") !== a.lease.token ||
        value(job, "semanticsRevision") !== a.evaluator.semanticsRevision || value(job, "buildId") !== a.evaluator.buildId)
      throw new RangeError("assignment is stale or does not match the leased DynamoDB job");
    if ((numberValue(job, "leaseExpiresAtMs") ?? 0) <= now) throw new RangeError("assignment lease has expired");
  }

  #assertRun(command: ReceiptCommand, run: Item, now: number): void {
    const state = value(run, "state");
    if (value(run, "runId") !== command.assignment.runId || value(run, "ownerId") !== command.ownerId)
      throw new RangeError("run belongs to another owner");
    if (state !== "ACTIVE" && state !== "PAUSED") throw new RangeError(`run does not accept new receipts in ${state ?? "missing"} state`);
    const deadline = numberValue(run, "expiresAtMs");
    if (deadline !== undefined && deadline <= now) throw new RangeError("run deadline has expired");
  }

  #transaction(command: ReceiptCommand, receipt: SubmissionReceipt, state: any, intervalWidth: bigint, now: number): TransactWriteItemsCommand {
    const a = command.assignment;
    const nextJobRevision = (state.jobRevision as bigint) + 1n;
    const nextRunRevision = (state.runRevision as bigint) + 1n;
    const nextUnits = (state.outstandingUnits as bigint) - 1n;
    const nextOutstanding = (state.outstandingCandidates as bigint) - intervalWidth;
    const nextSubmitted = (state.submittedCandidates as bigint) + intervalWidth;
    const nextPendingIngestion = (state.currentPendingIngestionCount as number) + 1;
    const allocated = decimal(state.run as Item, "allocatedCandidates");
    const allowance = decimal(state.run as Item, "candidateAllowance");
    const nextRunState = allocated >= allowance && nextUnits === 0n ? "COMPLETED" : value(state.run as Item, "state")!;
    const jobUpdate: NonNullable<ConstructorParameters<typeof TransactWriteItemsCommand>[0]["TransactItems"]>[number] = {
      Update: {
        TableName: this.#tables.jobs,
        Key: { jobId: s(a.jobId) },
        UpdateExpression: "SET #state = :submitted, #revision = :nextRevision REMOVE #statusRunId, #statusJobSortKey, #leaseDueShard, #leaseDueAtMs",
        ConditionExpression: "#state = :leased AND #runId = :runId AND #campaignId = :campaignId AND #length = :length AND #startId = :startId AND #endId = :endId AND #generation = :generation AND #leaseToken = :leaseToken AND #semanticsRevision = :semanticsRevision AND #buildId = :buildId AND #leaseExpiresAtMs > :now AND #revision = :revision",
        ExpressionAttributeNames: { "#state": "state", "#revision": "revision", "#runId": "runId", "#campaignId": "campaignId",
          "#length": "length", "#startId": "startId", "#endId": "endId", "#generation": "generation", "#leaseToken": "leaseToken",
          "#semanticsRevision": "semanticsRevision", "#buildId": "buildId", "#leaseExpiresAtMs": "leaseExpiresAtMs",
          "#statusRunId": "statusRunId", "#statusJobSortKey": "statusJobSortKey", "#leaseDueShard": "leaseDueShard", "#leaseDueAtMs": "leaseDueAtMs" },
        ExpressionAttributeValues: { ":submitted": s("SUBMITTED"), ":leased": s("LEASED"), ":nextRevision": s(nextJobRevision.toString()),
          ":revision": s((state.jobRevision as bigint).toString()), ":runId": s(a.runId), ":campaignId": s(a.campaignId),
          ":length": s(String(a.length)), ":startId": s(a.interval.startId), ":endId": s(a.interval.endId),
          ":generation": s(a.lease.generation), ":leaseToken": s(a.lease.token), ":semanticsRevision": s(a.evaluator.semanticsRevision),
          ":buildId": s(a.evaluator.buildId), ":now": n(now) },
      },
    };
    const runUpdate: NonNullable<ConstructorParameters<typeof TransactWriteItemsCommand>[0]["TransactItems"]>[number] = {
      Update: {
        TableName: this.#tables.runs,
        Key: { runId: s(a.runId) },
        UpdateExpression: "SET #state = :nextState, #outstandingUnits = :nextUnits, #outstandingCandidates = :nextOutstanding, #submittedCandidates = :nextSubmitted, #pendingIngestion = :nextPendingIngestion, #revision = :nextRevision",
        ConditionExpression: "#ownerId = :ownerId AND (#state = :active OR #state = :paused) AND (attribute_not_exists(#expiresAtMs) OR #expiresAtMs > :now) AND #outstandingUnits = :oldUnits AND #outstandingCandidates = :oldOutstanding AND #submittedCandidates = :oldSubmitted AND #pendingIngestion = :oldPendingIngestion AND #revision = :revision",
        ExpressionAttributeNames: { "#ownerId": "ownerId", "#state": "state", "#expiresAtMs": "expiresAtMs", "#outstandingUnits": "outstandingUnits",
          "#outstandingCandidates": "outstandingCandidates", "#submittedCandidates": "submittedCandidates", "#pendingIngestion": "pendingIngestionCount", "#revision": "revision" },
        ExpressionAttributeValues: { ":ownerId": s(command.ownerId), ":active": s("ACTIVE"), ":paused": s("PAUSED"), ":now": n(now), ":nextState": s(nextRunState),
          ":oldUnits": s((state.outstandingUnits as bigint).toString()), ":nextUnits": s(nextUnits.toString()),
          ":oldOutstanding": s((state.outstandingCandidates as bigint).toString()), ":nextOutstanding": s(nextOutstanding.toString()),
          ":oldSubmitted": s((state.submittedCandidates as bigint).toString()), ":nextSubmitted": s(nextSubmitted.toString()),
        ":oldPendingIngestion": n(state.currentPendingIngestionCount as number), ":nextPendingIngestion": n(nextPendingIngestion),
          ":revision": s((state.runRevision as bigint).toString()), ":nextRevision": s(nextRunRevision.toString()) },
      },
    };
    const resultJson = JSON.stringify(receipt.result);
    const receiptPut: NonNullable<ConstructorParameters<typeof TransactWriteItemsCommand>[0]["TransactItems"]>[number] = {
      Put: { TableName: this.#tables.receipts,
        Item: { submissionId: s(command.submissionId), ownerId: s(command.ownerId), runId: s(a.runId), jobId: s(a.jobId),
          receiptRunId: s(a.runId), receiptSortKey: s(`${receipt.receivedAt}#${command.submissionId}`),
          generation: s(a.lease.generation), leaseTokenHash: s(createHash("sha256").update(a.lease.token, "utf8").digest("hex")),
          contentHash: s(command.contentHash), resultJson: s(resultJson), receivedAt: s(receipt.receivedAt),
          state: s("RECEIVED"), validation: s("PENDING"), ingestPendingShard: s(ingestionShard(command.submissionId)), ingestPendingDueAtMs: n(now) },
        ConditionExpression: "attribute_not_exists(submissionId)" },
    };
    const outboxId = `ingest:${command.submissionId}`;
    const eventId = outboxId;
    const payloadJson = JSON.stringify({ version: 1, eventId, kind: "INGEST_SUBMISSION", submissionId: command.submissionId, jobId: a.jobId });
    const pendingShard = String(createHash("sha256").update(eventId, "utf8").digest()[0] % 16).padStart(2, "0");
    const outboxPut: NonNullable<ConstructorParameters<typeof TransactWriteItemsCommand>[0]["TransactItems"]>[number] = {
      Put: { TableName: this.#tables.outbox,
        Item: { outboxId: s(outboxId), kind: s("INGEST_SUBMISSION"), submissionId: s(command.submissionId), jobId: s(a.jobId), runId: s(a.runId),
          eventId: s(eventId), payloadJson: s(payloadJson), createdAtMs: n(now), dispatchState: s("PENDING"), generation: s("0"),
          dueAtMs: n(now), failureCount: n(0), pendingShard: s(pendingShard), pendingDueAtMs: n(now) },
        ConditionExpression: "attribute_not_exists(outboxId)" },
    };
    return new TransactWriteItemsCommand({
      ClientRequestToken: transactionToken(command, state.jobRevision as bigint, state.runRevision as bigint, receipt.receivedAt),
      TransactItems: [jobUpdate, runUpdate, receiptPut, outboxPut],
    });
  }

  #receipt(command: ReceiptCommand, receivedAt: string): SubmissionReceipt {
    return { submissionId: command.submissionId, jobId: command.assignment.jobId,
      contentHash: command.contentHash, state: "received", validation: "pending", receivedAt,
      result: { ...command.result, validation: { report: "reported", winnerReplay: "pending", assurance: "unselected" } } };
  }

  #matchExisting(stored: StoredReceipt, command: ReceiptCommand): SubmissionReceipt {
    const existing = stored.receipt;
    if (stored.ownerId !== command.ownerId) throw new RangeError("receipt belongs to another run owner");
    if (existing.contentHash !== command.contentHash || existing.jobId !== command.assignment.jobId ||
        existing.result.leaseGeneration !== command.assignment.lease.generation ||
        stored.leaseTokenHash !== createHash("sha256").update(command.assignment.lease.token, "utf8").digest("hex")) {
      throw new RangeError("submissionId already exists with conflicting content or identity");
    }
    return existing;
  }
}

/** Exposed for deterministic test-vector construction; IDs stay as decimal strings. */
export function canonicalReceiptCommand(input: unknown, ownerId: string): ReceiptCommand {
  const wire = input as Record<string, unknown> | null;
  if (!wire || typeof wire !== "object") throw new TypeError("receipt body must be an object");
  return prepareReceiptCommand({ ...wire, ownerId }, digest);
}

export function parseDynamoReceiptResult(value: unknown, assignment: unknown): CanonicalUnitResult {
  return parseCanonicalUnitResult(value, parseAssignedInterval(assignment));
}
