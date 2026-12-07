import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { SQSClient } from "@aws-sdk/client-sqs";
import { DynamoIngestionStore } from "./dynamo-ingestion-store.ts";
import { DynamoOutboxStore, SqsOutboxSender, createOutboxStreamHandler } from "./dynamo-outbox.ts";
import { createSqsIngestionHandler, createSqsVerificationPlanHandler } from "./sqs-ingestion-handler.ts";
import { runPersistentIngestionRepair, runPersistentOutboxRepair, runPersistentVerificationPlanRepair } from "./winner-replay-repair-state.ts";

type Runtime = ReturnType<typeof createRuntime> extends Promise<infer T> ? T : never;
let runtimePromise: Promise<Runtime> | undefined;
const env = (key: string): string => { const value = process.env[key]; if (!value?.trim()) throw new Error(`missing required environment variable ${key}`); return value; };
const positive = (key: string, fallback: number, max: number): number => {
  const raw = process.env[key]; if (raw === undefined) return fallback;
  if (!/^[1-9][0-9]*$/.test(raw) || Number(raw) > max) throw new Error(`${key} must be a positive integer no greater than ${max}`);
  return Number(raw);
};

async function createRuntime() {
  const ddb = new DynamoDBClient({});
  const sqs = new SQSClient({});
  const tables = { runs: env("RUNS_TABLE"), jobs: env("JOBS_TABLE"), receipts: env("RECEIPTS_TABLE"),
    reportedCoverage: env("REPORTED_COVERAGE_TABLE"), verificationPlans: env("VERIFICATION_PLANS_TABLE"),
    verificationClaims: env("VERIFICATION_CLAIMS_TABLE"), replayJobs: env("REPLAY_JOBS_TABLE"), outbox: env("OUTBOX_TABLE") };
  const ingestion = new DynamoIngestionStore({ client: ddb, tables,
    verificationPlanPendingIndex: env("VERIFICATION_PLAN_PENDING_INDEX") });
  const outbox = new DynamoOutboxStore({ client: ddb, table: tables.outbox, pendingIndex: env("OUTBOX_PENDING_INDEX"), receiptsTable: tables.receipts });
  const sender = new SqsOutboxSender(sqs, {
    INGEST_SUBMISSION: env("RESULTS_QUEUE_URL"),
    EXPAND_VERIFICATION_PLAN: env("PLANNER_QUEUE_URL"),
    RUN_WINNER_REPLAY: env("REPLAY_QUEUE_URL"),
  });
  return {
    ddb, ingestion, outbox, sender,
    ingestionHandler: createSqsIngestionHandler(ingestion),
    plannerHandler: createSqsVerificationPlanHandler(ingestion, { leaseMs: positive("PLANNER_LEASE_MS", 25_000, 30_000), pageSize: positive("PLANNER_PAGE_SIZE", 20, 20) }),
    streamHandler: await createOutboxStreamHandler({ store: outbox, sender, leaseMs: positive("OUTBOX_LEASE_MS", 25_000, 30_000) }),
  };
}

async function runtime() { runtimePromise ??= createRuntime(); return runtimePromise; }

/** SQS consumer for original receipt events; performs one idempotent acceptance transaction per record. */
export async function ingestionHandler(event: Parameters<Awaited<ReturnType<typeof runtime>>["ingestionHandler"]>[0]) {
  return (await runtime()).ingestionHandler(event);
}

/** SQS consumer for one bounded verification-plan page per record. */
export async function plannerHandler(event: Parameters<Awaited<ReturnType<typeof runtime>>["plannerHandler"]>[0]) {
  return (await runtime()).plannerHandler(event);
}

/** DynamoDB INSERT dispatcher; READY_INTERVAL remains untouched for its future allocator consumer. */
export async function outboxStreamHandler(event: { Records?: Array<any> }) {
  return (await runtime()).streamHandler(event);
}

/** Scheduled recovery of due result, planner, and replay outbox notifications with persisted per-kind cursors. */
export async function outboxRepairHandler() {
  const r = await runtime();
  return runPersistentOutboxRepair({ client: r.ddb, stateTable: env("REPAIR_STATE_TABLE"), store: r.outbox, sender: r.sender,
    bounds: { pageSize: positive("OUTBOX_REPAIR_PAGE_SIZE", 50, 1000), maxPagesPerShard: positive("OUTBOX_REPAIR_MAX_PAGES_PER_SHARD", 2, 10),
      leaseMs: positive("OUTBOX_LEASE_MS", 25_000, 30_000) } });
}

/** Scheduled repair for DISPATCHED ingestion events whose SQS retention window elapsed. */
export async function ingestionRepairHandler() {
  const r = await runtime();
  return runPersistentIngestionRepair({ client: r.ddb, stateTable: env("REPAIR_STATE_TABLE"), receiptsTable: env("RECEIPTS_TABLE"),
    pendingIndex: env("RECEIPTS_PENDING_INGESTION_INDEX"), outbox: r.outbox,
    bounds: { pageSize: positive("INGESTION_REPAIR_PAGE_SIZE", 50, 1000), maxPagesPerShard: positive("INGESTION_REPAIR_MAX_PAGES_PER_SHARD", 2, 10),
      maxReceiptsPerInvocation: positive("INGESTION_REPAIR_MAX_RECEIPTS", 500, 10_000) } });
}

/** Scheduled recovery for due, partially expanded winner plans. */
export async function plannerRepairHandler() {
  const r = await runtime();
  return runPersistentVerificationPlanRepair({ client: r.ddb, stateTable: env("REPAIR_STATE_TABLE"), store: r.ingestion,
    bounds: { pageSize: positive("PLANNER_REPAIR_PAGE_SIZE", 50, 1000), maxPagesPerShard: positive("PLANNER_REPAIR_MAX_PAGES_PER_SHARD", 2, 10),
      maxPlansPerPage: positive("PLANNER_REPAIR_MAX_PLANS_PER_PAGE", 50, 1000), maxPlansPerInvocation: positive("PLANNER_REPAIR_MAX_PLANS", 500, 10_000),
      leaseMs: positive("PLANNER_LEASE_MS", 25_000, 30_000) } });
}
