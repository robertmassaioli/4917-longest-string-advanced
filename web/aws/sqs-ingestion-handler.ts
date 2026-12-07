import type { IngestionStore, IngestSubmissionCommand } from "../../coordinator/core/ingestion-store.ts";
import { isExpandVerificationPlanEnvelope, isIngestJobEnvelope } from "./dynamo-outbox.ts";
import type { VerificationPlanStore } from "../../coordinator/core/verification-plan.ts";

export interface SqsIngestionEvent { Records?: Array<{ messageId?: string; body?: string }>; }
export interface SqsBatchResponse { batchItemFailures: Array<{ itemIdentifier: string }>; }

/** Lambda SQS entry point. Failed or malformed receipt references remain visible for retry/DLQ handling. */
export function createSqsIngestionHandler(store: IngestionStore) {
  return async (event: SqsIngestionEvent): Promise<SqsBatchResponse> => {
    const batchItemFailures: SqsBatchResponse["batchItemFailures"] = [];
    for (const record of event.Records ?? []) {
      const messageId = record.messageId;
      if (!messageId) throw new TypeError("SQS record is missing messageId");
      try {
        const payload: unknown = JSON.parse(record.body ?? "");
        if (!isIngestJobEnvelope(payload)) throw new TypeError("invalid INGEST_SUBMISSION envelope");
        const command: IngestSubmissionCommand = { eventId: payload.eventId, submissionId: payload.submissionId, jobId: payload.jobId };
        await store.accept(command);
      } catch {
        batchItemFailures.push({ itemIdentifier: messageId });
      }
    }
    return { batchItemFailures };
  };
}

/** One bounded planner page per accepted event; retries and the due-plan sweeper recover lost signals. */
export function createSqsVerificationPlanHandler(store: VerificationPlanStore, options: { leaseMs: number; pageSize?: number }) {
  const pageSize = options.pageSize ?? 20;
  if (!Number.isSafeInteger(options.leaseMs) || options.leaseMs < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 20)
    throw new RangeError("planner lease must be positive and pageSize must be between 1 and 20");
  return async (event: SqsIngestionEvent): Promise<SqsBatchResponse> => {
    const batchItemFailures: SqsBatchResponse["batchItemFailures"] = [];
    for (const record of event.Records ?? []) {
      const messageId = record.messageId;
      if (!messageId) throw new TypeError("SQS record is missing messageId");
      try {
        const payload: unknown = JSON.parse(record.body ?? "");
        if (!isExpandVerificationPlanEnvelope(payload)) throw new TypeError("invalid EXPAND_VERIFICATION_PLAN envelope");
        const claim = await store.claimVerificationPlan(payload.planId, options.leaseMs);
        if (claim) await store.expandVerificationPlan(claim, pageSize);
      } catch {
        batchItemFailures.push({ itemIdentifier: messageId });
      }
    }
    return { batchItemFailures };
  };
}

/** Scheduled, sharded, page-bounded recovery for plans whose outbox signal was lost. */
export async function runVerificationPlanRepair(options: { store: VerificationPlanStore; shardCount: number; pageSize: number;
  maxPagesPerShard: number; maxPlansPerPage: number; leaseMs: number; startingShard?: number;
  maxPlansPerInvocation?: number; cursors?: Record<string, Record<string, unknown> | undefined> }) {
  if (options.shardCount !== 16 ||
      !Number.isSafeInteger(options.pageSize) || options.pageSize < 1 || options.pageSize > 1000 ||
      !Number.isSafeInteger(options.maxPagesPerShard) || options.maxPagesPerShard < 1 ||
      !Number.isSafeInteger(options.maxPlansPerPage) || options.maxPlansPerPage < 1 || options.maxPlansPerPage > 1000)
    throw new RangeError("verification repair requires all 16 shards and positive bounded page limits");
  const start = options.startingShard ?? 0;
  const maxPlans = options.maxPlansPerInvocation ?? options.shardCount * options.maxPagesPerShard * options.maxPlansPerPage;
  if (!Number.isSafeInteger(start) || start < 0 || start >= 16 || !Number.isSafeInteger(maxPlans) || maxPlans < 1 || maxPlans > 10_000)
    throw new RangeError("planner repair rotation or invocation bound is invalid");
  const cursors = { ...(options.cursors ?? {}) };
  let examined = 0, claimed = 0, failed = 0;
  for (let offset = 0; offset < options.shardCount && examined < maxPlans; offset++) {
    const shardNo = (start + offset) % options.shardCount;
    const shard = String(shardNo).padStart(2, "0");
    let cursor = cursors[shard];
    for (let pageNo = 0; pageNo < options.maxPagesPerShard; pageNo++) {
      const page = await options.store.listDueVerificationPlans(shard, Math.min(options.pageSize, options.maxPlansPerPage), cursor);
      for (const planId of page.planIds) {
        if (examined >= maxPlans) break;
        examined++;
        try {
          const claim = await options.store.claimVerificationPlan(planId, options.leaseMs);
          if (claim) { await options.store.expandVerificationPlan(claim, 20); claimed++; }
        } catch { failed++; }
      }
      cursor = page.cursor;
      if (!cursor) break;
    }
    cursors[shard] = cursor;
  }
  return { examined, claimed, failed, cursors, nextStartingShard: (start + 1) % options.shardCount };
}
