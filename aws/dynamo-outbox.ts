import { createHash, randomUUID } from "node:crypto";
import { GetItemCommand, QueryCommand, ScanCommand, TransactWriteItemsCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { SendMessageCommand } from "@aws-sdk/client-sqs";

export interface IngestJobEnvelope {
  version: 1;
  eventId: string;
  kind: "INGEST_SUBMISSION";
  submissionId: string;
  jobId: string;
}
export interface ExpandVerificationPlanEnvelope { version: 1; eventId: string; kind: "EXPAND_VERIFICATION_PLAN"; planId: string; }
export interface RunWinnerReplayEnvelope { version: 1; eventId: string; kind: "RUN_WINNER_REPLAY"; replayId: string; }
export interface ReadyIntervalEnvelope {
  version: 1; eventId: string; kind: "READY_INTERVAL"; readyId: string; revision: string; campaignShard: string; readyKey: string;
}
export type DurableOutboxEnvelope = IngestJobEnvelope | ExpandVerificationPlanEnvelope | RunWinnerReplayEnvelope | ReadyIntervalEnvelope;

export interface OutboxClaim {
  eventId: string;
  generation: string;
  token: string;
  leaseUntilMs: number;
  envelope: unknown;
}

export interface OutboxCursor { ExclusiveStartKey?: Record<string, any>; }
export interface OutboxDuePage { eventIds: string[]; cursor?: OutboxCursor; }
export interface OutboxPort {
  claim(eventId: string, leaseMs: number): Promise<OutboxClaim | null>;
  markDispatched(claim: OutboxClaim): Promise<void>;
  defer(claim: OutboxClaim, failure: { message: string; retryable?: boolean }): Promise<void>;
  listDue(shard: string, limit: number, cursor?: OutboxCursor, kind?: DurableOutboxEnvelope["kind"]): Promise<OutboxDuePage>;
}
export interface DynamoOutboxOptions {
  client: { send(command: unknown): Promise<any> };
  table: string;
  pendingIndex: string;
  clock?: () => number;
  token?: () => string;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  receiptsTable?: string;
}

type Item = Record<string, { S?: string; N?: string; M?: Record<string, any> }>;
const s = (S: string) => ({ S });
const n = (N: number) => ({ N: String(N) });
const str = (item: Item, key: string) => item[key]?.S;
const num = (item: Item, key: string) => Number(item[key]?.N ?? "0");
function isConditional(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === "ConditionalCheckFailedException" || name === "TransactionCanceledException";
}
function envelope(item: Item): unknown {
  const raw = str(item, "payloadJson");
  if (raw) { try { return JSON.parse(raw); } catch { return raw; } }
  return { version: 0, eventId: str(item, "eventId") ?? str(item, "outboxId"), kind: str(item, "kind"),
    submissionId: str(item, "submissionId"), jobId: str(item, "jobId") };
}
function dueId(item: Item): string | undefined { return str(item, "eventId") ?? str(item, "outboxId"); }

export class DynamoOutboxStore implements OutboxPort {
  readonly #client: DynamoOutboxOptions["client"];
  readonly #table: string;
  readonly #index: string;
  readonly #clock: () => number;
  readonly #token: () => string;
  readonly #base: number;
  readonly #max: number;
  readonly #receipts?: string;
  constructor(options: DynamoOutboxOptions) {
    if (!options.table.trim() || !options.pendingIndex.trim()) throw new TypeError("outbox table and pending index are required");
    this.#client = options.client; this.#table = options.table; this.#index = options.pendingIndex;
    this.#clock = options.clock ?? Date.now; this.#token = options.token ?? randomUUID;
    this.#base = options.baseBackoffMs ?? 1_000; this.#max = options.maxBackoffMs ?? 15 * 60_000;
    this.#receipts = options.receiptsTable;
    if (!Number.isSafeInteger(this.#base) || this.#base < 1 || !Number.isSafeInteger(this.#max) || this.#max < this.#base)
      throw new RangeError("backoff bounds must be positive safe integers and max >= base");
  }

  async claim(eventId: string, leaseMs: number): Promise<OutboxClaim | null> {
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new RangeError("leaseMs must be a positive safe integer");
    const now = this.#clock();
    const response = await this.#client.send(new GetItemCommand({ TableName: this.#table,
      Key: { outboxId: s(eventId) }, ConsistentRead: true }));
    const item = response.Item as Item | undefined;
    if (!item) return null;
    const due = num(item, "dueAtMs");
    const state = str(item, "dispatchState");
    if (due > now || state === "DISPATCHED" || state === "FAILED") return null;
    const oldGeneration = str(item, "generation") ?? "0";
    if (!/^(0|[1-9][0-9]*)$/.test(oldGeneration)) throw new Error(`invalid outbox generation for ${eventId}`);
    const generation = (BigInt(oldGeneration) + 1n).toString();
    const token = this.#token();
    const leaseUntilMs = now + leaseMs;
    try {
      await this.#client.send(new UpdateItemCommand({ TableName: this.#table,
        Key: { outboxId: s(eventId) },
        UpdateExpression: "SET #state = :dispatching, #generation = :generation, #leaseToken = :token, #leaseUntilMs = :leaseUntil, #pendingDueAtMs = :leaseUntil",
        ConditionExpression: "#generation = :oldGeneration AND #dueAtMs <= :now AND (attribute_not_exists(#state) OR #state = :pending OR (#state = :dispatching AND #leaseUntilMs <= :now))",
        ExpressionAttributeNames: { "#state": "dispatchState", "#generation": "generation", "#leaseToken": "leaseToken",
          "#leaseUntilMs": "leaseUntilMs", "#dueAtMs": "dueAtMs", "#pendingDueAtMs": "pendingDueAtMs" },
        ExpressionAttributeValues: { ":dispatching": s("DISPATCHING"), ":pending": s("PENDING"), ":generation": s(generation),
          ":oldGeneration": s(oldGeneration), ":token": s(token), ":leaseUntil": n(leaseUntilMs), ":now": n(now) } }));
    } catch (error) { if (isConditional(error)) return null; throw error; }
    return { eventId, generation, token, leaseUntilMs, envelope: envelope(item) };
  }

  async markDispatched(claim: OutboxClaim): Promise<void> {
    await this.#client.send(new UpdateItemCommand({ TableName: this.#table, Key: { outboxId: s(claim.eventId) },
      UpdateExpression: "SET #state = :dispatched, #dispatchedAtMs = :now REMOVE #leaseToken, #leaseUntilMs, #pendingShard, #pendingDueAtMs",
      ConditionExpression: "#state = :dispatching AND #generation = :generation AND #leaseToken = :token AND #leaseUntilMs > :now",
      ExpressionAttributeNames: { "#state": "dispatchState", "#dispatchedAtMs": "dispatchedAtMs", "#leaseToken": "leaseToken",
        "#leaseUntilMs": "leaseUntilMs", "#generation": "generation", "#pendingShard": "pendingShard", "#pendingDueAtMs": "pendingDueAtMs" },
      ExpressionAttributeValues: { ":dispatched": s("DISPATCHED"), ":dispatching": s("DISPATCHING"),
        ":generation": s(claim.generation), ":token": s(claim.token), ":now": n(this.#clock()) } }));
  }

  async defer(claim: OutboxClaim, failure: { message: string; retryable?: boolean }): Promise<void> {
    const now = this.#clock();
    const response = await this.#client.send(new GetItemCommand({ TableName: this.#table,
      Key: { outboxId: s(claim.eventId) }, ConsistentRead: true }));
    const item = response.Item as Item | undefined;
    if (!item) return;
    const failures = num(item, "failureCount") + 1;
    const delay = Math.min(this.#max, this.#base * 2 ** Math.min(failures - 1, 30));
    const retryable = failure.retryable !== false;
    const shard = str(item, "pendingShard") ?? shardFor(claim.eventId);
    await this.#client.send(new UpdateItemCommand({ TableName: this.#table, Key: { outboxId: s(claim.eventId) },
      UpdateExpression: retryable
        ? "SET #state = :pending, #failureCount = :failures, #lastFailure = :failure, #dueAtMs = :due, #pendingShard = :shard, #pendingDueAtMs = :due REMOVE #leaseToken, #leaseUntilMs"
        : "SET #state = :failed, #failureCount = :failures, #lastFailure = :failure REMOVE #leaseToken, #leaseUntilMs, #pendingShard, #pendingDueAtMs",
      ConditionExpression: "#state = :dispatching AND #generation = :generation AND #leaseToken = :token AND #leaseUntilMs > :now",
      ExpressionAttributeNames: { "#state": "dispatchState", "#failureCount": "failureCount", "#lastFailure": "lastFailure",
        "#dueAtMs": "dueAtMs", "#pendingShard": "pendingShard", "#pendingDueAtMs": "pendingDueAtMs", "#leaseToken": "leaseToken",
        "#leaseUntilMs": "leaseUntilMs", "#generation": "generation" },
      ExpressionAttributeValues: { ":pending": s("PENDING"), ...(retryable ? {} : { ":failed": s("FAILED") }), ":dispatching": s("DISPATCHING"),
        ":failures": n(failures), ":failure": s(failure.message.slice(0, 1000)), ":due": n(now + delay), ":shard": s(shard),
        ":generation": s(claim.generation), ":token": s(claim.token), ":now": n(now) } }));
  }

  async listDue(shard: string, limit: number, cursor?: OutboxCursor, kind?: DurableOutboxEnvelope["kind"]): Promise<OutboxDuePage> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new RangeError("limit must be between 1 and 1000");
    const response = await this.#client.send(new QueryCommand({ TableName: this.#table, IndexName: this.#index,
      KeyConditionExpression: "#shard = :shard AND #pendingDueAtMs <= :now",
      ...(kind ? { FilterExpression: "#kind = :kind", ExpressionAttributeNames: { "#shard": "pendingShard", "#pendingDueAtMs": "pendingDueAtMs", "#kind": "kind" },
        ExpressionAttributeValues: { ":shard": s(shard), ":now": n(this.#clock()), ":kind": s(kind) } } : {
        ExpressionAttributeNames: { "#shard": "pendingShard", "#pendingDueAtMs": "pendingDueAtMs" },
        ExpressionAttributeValues: { ":shard": s(shard), ":now": n(this.#clock()) } }), Limit: limit,
      ExclusiveStartKey: cursor?.ExclusiveStartKey }));
    const items = (response.Items ?? []) as Item[];
    return { eventIds: items.map(dueId).filter((id): id is string => !!id),
      cursor: response.LastEvaluatedKey ? { ExclusiveStartKey: response.LastEvaluatedKey } : undefined };
  }

  /** Re-arm the original deterministic ingestion event if its SQS copy aged out. */
  async rearmIngestion(submissionId: string, jobId: string): Promise<boolean> {
    if (!this.#receipts) throw new Error("receipt table is required for ingestion recovery");
    if (!submissionId || !jobId) throw new TypeError("submissionId and jobId are required");
    const eventId = `ingest:${submissionId}`, now = this.#clock();
    const payloadJson = JSON.stringify({ version: 1, eventId, kind: "INGEST_SUBMISSION", submissionId, jobId });
    try {
      await this.#client.send(new TransactWriteItemsCommand({ TransactItems: [
        { ConditionCheck: { TableName: this.#receipts, Key: { submissionId: s(submissionId) },
          ConditionExpression: "#receiptState = :received AND #jobId = :jobId AND attribute_exists(#pendingDue)",
          ExpressionAttributeNames: { "#receiptState": "state", "#jobId": "jobId", "#pendingDue": "ingestPendingDueAtMs" },
          ExpressionAttributeValues: { ":received": s("RECEIVED"), ":jobId": s(jobId) } } },
        { Update: { TableName: this.#table, Key: { outboxId: s(eventId) },
          UpdateExpression: "SET #state = :pending, #due = :now, #shard = :shard, #pendingDue = :now, #eventId = :eventId, #payload = :payload REMOVE #dispatchedAt, #leaseToken, #leaseUntil",
          ConditionExpression: "#state = :dispatched AND #kind = :kind AND #submissionId = :submissionId AND #jobId = :jobId AND #eventId = :eventId",
          ExpressionAttributeNames: { "#state": "dispatchState", "#due": "dueAtMs", "#shard": "pendingShard", "#pendingDue": "pendingDueAtMs",
            "#eventId": "eventId", "#payload": "payloadJson", "#dispatchedAt": "dispatchedAtMs", "#leaseToken": "leaseToken", "#leaseUntil": "leaseUntilMs",
            "#kind": "kind", "#submissionId": "submissionId", "#jobId": "jobId" },
          ExpressionAttributeValues: { ":pending": s("PENDING"), ":dispatched": s("DISPATCHED"), ":kind": s("INGEST_SUBMISSION"),
            ":submissionId": s(submissionId), ":jobId": s(jobId), ":eventId": s(eventId), ":now": n(now), ":shard": s(shardFor(eventId)), ":payload": s(payloadJson) } } },
      ] }));
      return true;
    } catch (error) { if (isConditional(error)) return false; throw error; }
  }
}

export function isIngestJobEnvelope(value: unknown): value is IngestJobEnvelope {
  if (!value || typeof value !== "object") return false;
  const e = value as Record<string, unknown>;
  return e.version === 1 && e.kind === "INGEST_SUBMISSION" && typeof e.eventId === "string" && e.eventId.length > 0 &&
    typeof e.submissionId === "string" && e.submissionId.length > 0 && typeof e.jobId === "string" && e.jobId.length > 0;
}

export function isExpandVerificationPlanEnvelope(value: unknown): value is ExpandVerificationPlanEnvelope {
  if (!value || typeof value !== "object") return false;
  const e = value as Record<string, unknown>;
  return e.version === 1 && e.kind === "EXPAND_VERIFICATION_PLAN" && typeof e.eventId === "string" && !!e.eventId && typeof e.planId === "string" && !!e.planId;
}

export function isRunWinnerReplayEnvelope(value: unknown): value is RunWinnerReplayEnvelope {
  if (!value || typeof value !== "object") return false;
  const e = value as Record<string, unknown>;
  return e.version === 1 && e.kind === "RUN_WINNER_REPLAY" && typeof e.eventId === "string" && !!e.eventId && typeof e.replayId === "string" && !!e.replayId;
}

export function isReadyIntervalEnvelope(value: unknown): value is ReadyIntervalEnvelope {
  if (!value || typeof value !== "object") return false;
  const e = value as Record<string, unknown>;
  return e.version === 1 && e.kind === "READY_INTERVAL" && typeof e.eventId === "string" && !!e.eventId &&
    typeof e.readyId === "string" && !!e.readyId && typeof e.revision === "string" && /^(0|[1-9][0-9]*)$/.test(e.revision) &&
    typeof e.campaignShard === "string" && !!e.campaignShard && typeof e.readyKey === "string" && /^\d{20}$/.test(e.readyKey);
}

function isDurableEnvelope(value: unknown): value is DurableOutboxEnvelope {
  return isIngestJobEnvelope(value) || isExpandVerificationPlanEnvelope(value) || isRunWinnerReplayEnvelope(value) || isReadyIntervalEnvelope(value);
}

export type DispatchableOutboxEnvelope = IngestJobEnvelope | ExpandVerificationPlanEnvelope | RunWinnerReplayEnvelope;
const DISPATCHABLE_KINDS = ["INGEST_SUBMISSION", "EXPAND_VERIFICATION_PLAN", "RUN_WINNER_REPLAY"] as const;
export interface SqsSender { send(envelope: DispatchableOutboxEnvelope): Promise<void>; }
export class SqsOutboxSender implements SqsSender {
  readonly #client: { send(command: unknown): Promise<unknown> };
  readonly #queueUrls: Record<string, string>;
  constructor(client: { send(command: unknown): Promise<unknown> }, queueUrls: string | Partial<Record<DispatchableOutboxEnvelope["kind"], string>>) {
    this.#client = client;
    this.#queueUrls = typeof queueUrls === "string" ? { INGEST_SUBMISSION: queueUrls } : { ...queueUrls };
    if (Object.values(this.#queueUrls).some(url => typeof url !== "string" || !/^https:\/\//.test(url)))
      throw new TypeError("trusted HTTPS SQS queue URLs are required");
  }
  async send(event: DispatchableOutboxEnvelope): Promise<void> {
    const queueUrl = this.#queueUrls[event.kind];
    if (!queueUrl) throw new Error(`no trusted SQS queue configured for ${event.kind}`);
    await this.#client.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: JSON.stringify(event) }));
  }
}

export async function dispatchOutboxEvent(store: OutboxPort, sender: SqsSender, eventId: string, leaseMs: number): Promise<boolean> {
  const claim = await store.claim(eventId, leaseMs);
  if (!claim) return false;
  try {
    if (!isDispatchableEnvelope(claim.envelope) || claim.envelope.eventId !== eventId) {
      await store.defer(claim, { message: "unsupported outbox envelope version, kind, or event identity", retryable: false });
      throw new Error("unsupported outbox envelope; event marked FAILED for operator review");
    }
    await sender.send(claim.envelope);
    await store.markDispatched(claim);
    return true;
  } catch (error) {
    // A send may have succeeded before a timeout or mark failure. Retrying is safe only
    // because the same durable eventId is retained in the SQS message body.
    if (isDispatchableEnvelope(claim.envelope)) await store.defer(claim, { message: error instanceof Error ? error.message : String(error) }).catch(() => undefined);
    throw error;
  }
}

export interface StreamRecord { eventName?: string; dynamodb?: { SequenceNumber?: string; NewImage?: Record<string, any> }; }
export async function createOutboxStreamHandler(options: { store: OutboxPort; sender: SqsSender; leaseMs: number }) {
  return async (event: { Records?: StreamRecord[] }) => {
    const batchItemFailures: { itemIdentifier: string }[] = [];
    for (const record of event.Records ?? []) {
      if (record.eventName !== "INSERT") continue;
      const image = record.dynamodb?.NewImage;
      const kind = image?.kind?.S;
      // READY_INTERVAL is owned by the allocator notification consumer. Leave its
      // outbox row untouched until that consumer is implemented.
      if (kind === "READY_INTERVAL") continue;
      const eventId = image?.eventId?.S ?? image?.outboxId?.S;
      const sequence = record.dynamodb?.SequenceNumber;
      if (!eventId || !sequence) { if (sequence) batchItemFailures.push({ itemIdentifier: sequence }); continue; }
      try { await dispatchOutboxEvent(options.store, options.sender, eventId, options.leaseMs); }
      catch { batchItemFailures.push({ itemIdentifier: sequence }); }
    }
    return { batchItemFailures };
  };
}

export async function runOutboxRepair(options: { store: OutboxPort; sender: SqsSender; shardCount: number; pageSize: number;
  maxPagesPerShard: number; cursors?: Record<string, OutboxCursor | undefined>; leaseMs: number; kind?: DurableOutboxEnvelope["kind"]; startingShard?: number }) {
  if (!Number.isSafeInteger(options.shardCount) || options.shardCount < 1 || options.shardCount > 256 ||
      !Number.isSafeInteger(options.maxPagesPerShard) || options.maxPagesPerShard < 1)
    throw new RangeError("shardCount and maxPagesPerShard must be positive bounded integers");
  const cursors = { ...(options.cursors ?? {}) };
  const start = options.startingShard ?? 0;
  if (!Number.isSafeInteger(start) || start < 0 || start >= options.shardCount) throw new RangeError("startingShard must be within shardCount");
  let examined = 0, dispatched = 0, failed = 0;
  const kinds = options.kind ? [options.kind] : [...DISPATCHABLE_KINDS];
  if (kinds.some(kind => !DISPATCHABLE_KINDS.includes(kind as typeof DISPATCHABLE_KINDS[number])))
    throw new RangeError("READY_INTERVAL is not dispatched by this result pipeline");
  for (const kind of kinds) {
  for (let offset = 0; offset < options.shardCount; offset++) {
    const shardNo = (start + offset) % options.shardCount;
    const shard = String(shardNo).padStart(2, "0");
    let cursor = cursors[`${kind}:${shard}`];
    for (let pageNo = 0; pageNo < options.maxPagesPerShard; pageNo++) {
      const cursorKey = `${kind}:${shard}`;
      const page = await options.store.listDue(shard, options.pageSize, cursor, kind);
      for (const id of page.eventIds) {
        examined++;
        try { if (await dispatchOutboxEvent(options.store, options.sender, id, options.leaseMs)) dispatched++; }
        catch { failed++; }
      }
      cursor = page.cursor;
      if (!cursor) break;
    }
    cursors[`${kind}:${shard}`] = cursor;
  }
  }
  return { examined, dispatched, failed, cursors, nextStartingShard: (start + 1) % options.shardCount };
}

export function shardFor(eventId: string): string {
  return String(createHash("sha256").update(eventId, "utf8").digest()[0] % 16).padStart(2, "0");
}

function isDispatchableEnvelope(value: unknown): value is DispatchableOutboxEnvelope {
  return isIngestJobEnvelope(value) || isExpandVerificationPlanEnvelope(value) || isRunWinnerReplayEnvelope(value);
}

/** Paginated, conditional migration for legacy rows; existing outbox IDs are never changed. */
export async function backfillLegacyOutbox(options: { client: { send(command: unknown): Promise<any> }; table: string; pageSize?: number;
  maxPages?: number; cursor?: Record<string, any> }) {
  const pageSize = options.pageSize ?? 100, maxPages = options.maxPages ?? 10;
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 1000 || !Number.isSafeInteger(maxPages) || maxPages < 1)
    throw new RangeError("backfill page bounds must be positive and bounded");
  let cursor = options.cursor, scanned = 0, updated = 0;
  for (let pageNo = 0; pageNo < maxPages; pageNo++) {
    const page = await options.client.send(new ScanCommand({ TableName: options.table, Limit: pageSize,
      FilterExpression: "attribute_not_exists(#state)", ExpressionAttributeNames: { "#state": "dispatchState" }, ExclusiveStartKey: cursor }));
    for (const item of (page.Items ?? []) as Item[]) {
      scanned++;
      const id = str(item, "outboxId");
      const submissionId = str(item, "submissionId"), jobId = str(item, "jobId");
      if (!id || !submissionId || !jobId) continue;
      const eventId = id;
      const dueAtMs = num(item, "createdAtMs");
      const payloadJson = JSON.stringify({ version: 1, eventId, kind: "INGEST_SUBMISSION", submissionId, jobId });
      try {
        await options.client.send(new UpdateItemCommand({ TableName: options.table, Key: { outboxId: s(id) },
          UpdateExpression: "SET #state = :pending, #generation = :zero, #dueAtMs = :due, #failureCount = :zeroN, #shard = :shard, #pendingDueAtMs = :due, #eventId = :eventId, #payloadJson = :payload",
          ConditionExpression: "attribute_not_exists(#state)",
          ExpressionAttributeNames: { "#state": "dispatchState", "#generation": "generation", "#dueAtMs": "dueAtMs",
            "#failureCount": "failureCount", "#shard": "pendingShard", "#pendingDueAtMs": "pendingDueAtMs", "#eventId": "eventId", "#payloadJson": "payloadJson" },
          ExpressionAttributeValues: { ":pending": s("PENDING"), ":zero": s("0"), ":zeroN": n(0), ":due": n(dueAtMs),
            ":shard": s(shardFor(eventId)), ":eventId": s(eventId), ":payload": s(payloadJson) } }));
        updated++;
      } catch (error) { if (!isConditional(error)) throw error; }
    }
    cursor = page.LastEvaluatedKey;
    if (!cursor) break;
  }
  return { scanned, updated, cursor };
}
