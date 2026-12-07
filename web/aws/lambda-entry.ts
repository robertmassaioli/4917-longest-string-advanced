import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { S3Client } from "@aws-sdk/client-s3";
import { SQSClient } from "@aws-sdk/client-sqs";
import { DynamoOutboxStore, SqsOutboxSender, createOutboxStreamHandler } from "./dynamo-outbox.ts";
import { DynamoWinnerReplayStore } from "./dynamo-winner-replay-store.ts";
import { createSqsWinnerReplayHandler } from "./sqs-winner-replay-handler.ts";
import { S3WinnerReplayObjectStore } from "./s3-winner-replay-object-store.ts";
import { runPersistentReplayOutboxRepair, runPersistentWinnerReplayRepair } from "./winner-replay-repair-state.ts";
import { NativeReplayExecutor } from "../local/src/replay/replay-supervisor.ts";
import { lambdaArtifactPaths } from "./lambda-artifact.ts";

const env = (key: string): string => { const value = process.env[key]; if (!value?.trim()) throw new Error(`missing required environment variable ${key}`); return value; };
const positive = (key: string, fallback: number, max: number): number => {
  const raw = process.env[key]; if (raw === undefined) return fallback;
  if (!/^[1-9][0-9]*$/.test(raw) || Number(raw) > max) throw new Error(`${key} must be a positive integer no greater than ${max}`);
  return Number(raw);
};
const root = lambdaArtifactPaths(import.meta.url, "4917-replay-worker").root;
const ddb = new DynamoDBClient({}); const sqs = new SQSClient({}); const s3 = new S3Client({});
const jobs = env("REPLAY_JOBS_TABLE"), outboxTable = env("OUTBOX_TABLE"), pendingIndex = env("PENDING_INDEX"), queueUrl = env("REPLAY_QUEUE_URL");
const replayStore = new DynamoWinnerReplayStore({ client: ddb, replayJobs: jobs, outbox: outboxTable, pendingIndex });
const objectStore = new S3WinnerReplayObjectStore({ client: s3, bucket: env("CHECKPOINT_BUCKET"), maxBytes: positive("CHECKPOINT_MAX_BYTES", 32 * 1024 * 1024, 32 * 1024 * 1024) });
const manifest = JSON.parse(await readFile(resolve(root, "native", "artifact-manifest.json"), "utf8")) as { version: number; executable: string; sha256: string; buildId: string; semanticsRevision: string };
const { executablePath } = lambdaArtifactPaths(import.meta.url, manifest.executable);
const executableBytes = await readFile(executablePath);
const executableDigest = createHash("sha256").update(executableBytes).digest("hex");
if (manifest.version !== 1 || !/^[a-f0-9]{64}$/.test(manifest.sha256) || manifest.sha256 !== executableDigest || manifest.buildId !== `sha256:${executableDigest}` || !manifest.semanticsRevision)
  throw new Error("native replay artifact does not match its trusted manifest");
const executor = new NativeReplayExecutor({ executablePath: resolve(root, "native", manifest.executable), buildId: manifest.buildId,
  semanticsRevision: manifest.semanticsRevision, timeoutMs: positive("NATIVE_TIMEOUT_MS", 20_000, 25_000),
  killGraceMs: positive("NATIVE_KILL_GRACE_MS", 500, 2_000), instructionBudget: positive("NATIVE_INSTRUCTION_BUDGET", 100_000, 0xffff_ffff) });
const outboxStore = new DynamoOutboxStore({ client: ddb, table: outboxTable, pendingIndex });
const sender = new SqsOutboxSender(sqs, { RUN_WINNER_REPLAY: queueUrl });

const replayWorker = createSqsWinnerReplayHandler({ store: replayStore, objects: objectStore, executor,
  leaseMs: positive("REPLAY_LEASE_MS", 28_000, 30_000), budget: { remainingMs: () => Number(activeContext?.getRemainingTimeInMillis?.() ?? 30_000), minimumMs: positive("MIN_SLICE_BUDGET_MS", 23_000, 27_000) } });
let activeContext: { getRemainingTimeInMillis?(): number } | undefined;
export async function replayHandler(event: Parameters<typeof replayWorker>[0], context?: { getRemainingTimeInMillis?(): number }) {
  activeContext = context;
  try { return await replayWorker(event); } finally { activeContext = undefined; }
}
const dispatchReplayStream = await createOutboxStreamHandler({ store: outboxStore, sender, leaseMs: positive("OUTBOX_LEASE_MS", 25_000, 30_000) });
export async function outboxStreamHandler(event: { Records?: Array<any> }) {
  return dispatchReplayStream({ Records: (event.Records ?? []).filter(record => record.dynamodb?.NewImage?.kind?.S === "RUN_WINNER_REPLAY") });
}
export async function outboxRepairHandler() {
  return runPersistentReplayOutboxRepair({ client: ddb, stateTable: env("REPAIR_STATE_TABLE"), store: outboxStore, sender,
    bounds: { pageSize: positive("OUTBOX_REPAIR_PAGE_SIZE", 50, 1000), maxPagesPerShard: positive("OUTBOX_REPAIR_MAX_PAGES_PER_SHARD", 2, 10),
      leaseMs: positive("OUTBOX_LEASE_MS", 25_000, 30_000) } });
}
export async function replayRepairHandler() {
  return runPersistentWinnerReplayRepair({ client: ddb, stateTable: env("REPAIR_STATE_TABLE"), store: replayStore,
    bounds: { pageSize: positive("REPLAY_REPAIR_PAGE_SIZE", 50, 1000), maxPagesPerShard: positive("REPLAY_REPAIR_MAX_PAGES_PER_SHARD", 2, 1000),
      maxJobsPerInvocation: positive("REPLAY_REPAIR_MAX_JOBS", 500, 10_000) } });
}
