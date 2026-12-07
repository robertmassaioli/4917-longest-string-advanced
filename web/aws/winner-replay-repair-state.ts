import { GetItemCommand, PutItemCommand } from "@aws-sdk/client-dynamodb";
import type { WinnerReplayStore } from "../../coordinator/core/winner-replay.ts";
import { runWinnerReplayRepair } from "./sqs-winner-replay-handler.ts";
import { runIngestionRepair, type IngestionRecoveryPort } from "./ingestion-repair.ts";
import { runOutboxRepair, type OutboxPort, type SqsSender, type OutboxCursor } from "./dynamo-outbox.ts";
import { runVerificationPlanRepair } from "./sqs-ingestion-handler.ts";
import type { VerificationPlanStore } from "../../coordinator/core/verification-plan.ts";

const s = (S: string) => ({ S });
const REPAIR_KEY = "winner-replay-repair-v1";
export interface RepairStateClient { send(command: unknown): Promise<any>; }
export interface WinnerReplayRepairBounds { pageSize: number; maxPagesPerShard: number; maxJobsPerInvocation: number; }

function loadCursors(row: Record<string, { S?: string }> | undefined): Record<string, any> {
  if (!row?.cursorsJson?.S) return {};
  try { const parsed = JSON.parse(row.cursorsJson.S); if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(); return parsed; }
  catch { throw new Error("persisted repair cursors are malformed"); }
}

export async function runPersistentOutboxRepair(options: { client: RepairStateClient; stateTable: string; store: OutboxPort; sender: SqsSender;
  bounds: { pageSize: number; maxPagesPerShard: number; leaseMs: number } }) {
  const stateId = "result-outbox-repair-v1";
  const loaded = await options.client.send(new GetItemCommand({ TableName: options.stateTable, Key: { stateId: s(stateId) }, ConsistentRead: true }));
  const row = loaded.Item as Record<string, { S?: string }> | undefined;
  const cursors = loadCursors(row);
  const rawStart = row?.nextStartingShard?.S ?? "0";
  if (!/^(0|[1-9]|1[0-5])$/.test(rawStart)) throw new Error("persisted outbox repair starting shard is invalid");
  const result = await runOutboxRepair({ store: options.store, sender: options.sender, shardCount: 16, cursors, startingShard: Number(rawStart), ...options.bounds });
  await options.client.send(new PutItemCommand({ TableName: options.stateTable,
    Item: { stateId: s(stateId), nextStartingShard: s(String(result.nextStartingShard)), cursorsJson: s(JSON.stringify(result.cursors)) } }));
  return result;
}

export async function runPersistentIngestionRepair(options: { client: RepairStateClient; stateTable: string; receiptsTable: string;
  pendingIndex: string; outbox: IngestionRecoveryPort; bounds: { pageSize: number; maxPagesPerShard: number; maxReceiptsPerInvocation: number } }) {
  const stateId = "ingestion-repair-v1";
  const loaded = await options.client.send(new GetItemCommand({ TableName: options.stateTable, Key: { stateId: s(stateId) }, ConsistentRead: true }));
  const cursors = loadCursors(loaded.Item as Record<string, { S?: string }> | undefined);
  const result = await runIngestionRepair({ client: options.client, receiptsTable: options.receiptsTable,
    pendingIndex: options.pendingIndex, outbox: options.outbox, cursors, ...options.bounds });
  await options.client.send(new PutItemCommand({ TableName: options.stateTable,
    Item: { stateId: s(stateId), cursorsJson: s(JSON.stringify(result.cursors)) } }));
  return result;
}

export async function runPersistentVerificationPlanRepair(options: { client: RepairStateClient; stateTable: string;
  store: VerificationPlanStore; bounds: { pageSize: number; maxPagesPerShard: number; maxPlansPerPage: number; maxPlansPerInvocation: number; leaseMs: number } }) {
  const stateId = "verification-plan-repair-v1";
  const loaded = await options.client.send(new GetItemCommand({ TableName: options.stateTable, Key: { stateId: s(stateId) }, ConsistentRead: true }));
  const row = loaded.Item as Record<string, { S?: string }> | undefined;
  const rawStart = row?.nextStartingShard?.S ?? "0";
  if (!/^(0|[1-9]|1[0-5])$/.test(rawStart)) throw new Error("persisted planner repair starting shard is invalid");
  const result = await runVerificationPlanRepair({ store: options.store, shardCount: 16, startingShard: Number(rawStart),
    cursors: loadCursors(row), ...options.bounds });
  await options.client.send(new PutItemCommand({ TableName: options.stateTable,
    Item: { stateId: s(stateId), nextStartingShard: s(String(result.nextStartingShard)), cursorsJson: s(JSON.stringify(result.cursors)) } }));
  return result;
}

/** One scheduled invocation reads, advances and persists the shard rotation and all cursors. */
export async function runPersistentWinnerReplayRepair(options: { client: RepairStateClient; stateTable: string;
  store: WinnerReplayStore; bounds: WinnerReplayRepairBounds }) {
  const loaded = await options.client.send(new GetItemCommand({ TableName: options.stateTable, Key: { stateId: s(REPAIR_KEY) }, ConsistentRead: true }));
  const row = loaded.Item as Record<string, { S?: string }> | undefined;
  let startingShard = 0, cursors: Record<string, Record<string, unknown> | undefined> = {};
  if (row?.nextStartingShard?.S) {
    if (!/^(0|[1-9]|1[0-5])$/.test(row.nextStartingShard.S)) throw new Error("persisted replay repair starting shard is invalid");
    startingShard = Number(row.nextStartingShard.S);
  }
  if (row?.cursorsJson?.S) {
    try { const parsed = JSON.parse(row.cursorsJson.S); if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(); cursors = parsed; }
    catch { throw new Error("persisted replay repair cursors are malformed"); }
  }
  const result = await runWinnerReplayRepair({ store: options.store, shardCount: 16, startingShard,
    cursors, ...options.bounds });
  await options.client.send(new PutItemCommand({ TableName: options.stateTable,
    Item: { stateId: s(REPAIR_KEY), nextStartingShard: s(String(result.nextStartingShard)), cursorsJson: s(JSON.stringify(result.cursors)) } }));
  return result;
}

export async function runPersistentReplayOutboxRepair(options: { client: RepairStateClient; stateTable: string; store: OutboxPort; sender: SqsSender;
  bounds: { pageSize: number; maxPagesPerShard: number; leaseMs: number } }) {
  const loaded = await options.client.send(new GetItemCommand({ TableName: options.stateTable, Key: { stateId: s("winner-replay-outbox-repair-v1") }, ConsistentRead: true }));
  const raw = (loaded.Item as Record<string, { S?: string }> | undefined)?.cursorsJson?.S;
  let cursors: Record<string, OutboxCursor | undefined> = {};
  if (raw) { try { cursors = JSON.parse(raw); } catch { throw new Error("persisted replay outbox cursors are malformed"); } }
  const result = await runOutboxRepair({ store: options.store, sender: options.sender, shardCount: 16, cursors, ...options.bounds, kind: "RUN_WINNER_REPLAY" });
  await options.client.send(new PutItemCommand({ TableName: options.stateTable,
    Item: { stateId: s("winner-replay-outbox-repair-v1"), cursorsJson: s(JSON.stringify(result.cursors)) } }));
  return result;
}
