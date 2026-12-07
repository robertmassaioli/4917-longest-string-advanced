import { isRunWinnerReplayEnvelope } from "./dynamo-outbox.ts";
import type { WinnerReplayExecutor, WinnerReplayObjectStore, WinnerReplayStore } from "../../coordinator/core/winner-replay.ts";
import { runWinnerReplayOne } from "../../coordinator/core/winner-replay-runner.ts";

export interface SqsWinnerReplayEvent { Records?: Array<{ messageId?: string; body?: string }>; }

/** Each SQS record executes at most one native slice. Infrastructure failures are retried. */
export function createSqsWinnerReplayHandler(options: { store: WinnerReplayStore; objects: WinnerReplayObjectStore; executor: WinnerReplayExecutor; leaseMs: number;
  budget?: { remainingMs(): number; minimumMs: number } }) {
  if (!Number.isSafeInteger(options.leaseMs) || options.leaseMs < 1) throw new RangeError("replay leaseMs must be a positive safe integer");
  if (options.budget && (!Number.isSafeInteger(options.budget.minimumMs) || options.budget.minimumMs < 1)) throw new RangeError("minimum execution budget must be positive");
  return async (event: SqsWinnerReplayEvent) => {
    const batchItemFailures: Array<{ itemIdentifier: string }> = [];
    const records = event.Records ?? [];
    for (let index = 0; index < records.length; index++) {
      const record = records[index];
      if (!record.messageId) throw new TypeError("SQS record is missing messageId");
      if (options.budget && options.budget.remainingMs() < options.budget.minimumMs) {
        for (const pending of records.slice(index)) {
          if (!pending.messageId) throw new TypeError("SQS record is missing messageId");
          batchItemFailures.push({ itemIdentifier: pending.messageId });
        }
        break;
      }
      try {
        const payload: unknown = JSON.parse(record.body ?? "");
        if (!isRunWinnerReplayEnvelope(payload)) throw new TypeError("invalid RUN_WINNER_REPLAY envelope");
        await runWinnerReplayOne({ replayId: payload.replayId, leaseMs: options.leaseMs,
          store: options.store, objects: options.objects, executor: options.executor });
      } catch {
        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
    }
    return { batchItemFailures };
  };
}

/** Bounded, sharded recovery for jobs whose continuation notification was missed. */
export async function runWinnerReplayRepair(options: { store: WinnerReplayStore;
  shardCount: number; pageSize: number; maxPagesPerShard: number; maxJobsPerInvocation: number;
  startingShard?: number; cursors?: Record<string, Record<string, unknown> | undefined> }) {
  if (options.shardCount !== 16 || !Number.isSafeInteger(options.pageSize) || options.pageSize < 1 || options.pageSize > 1000 ||
      !Number.isSafeInteger(options.maxPagesPerShard) || options.maxPagesPerShard < 1 || options.maxPagesPerShard > 1000 ||
      !Number.isSafeInteger(options.maxJobsPerInvocation) || options.maxJobsPerInvocation < 1 || options.maxJobsPerInvocation > 10_000)
    throw new RangeError("replay repair bounds are invalid");
  const start = options.startingShard ?? 0;
  if (!Number.isSafeInteger(start) || start < 0 || start >= 16) throw new RangeError("startingShard must be between 0 and 15");
  const cursors = { ...(options.cursors ?? {}) }; let examined = 0, notified = 0, failed = 0;
  for (let offset = 0; offset < 16 && examined < options.maxJobsPerInvocation; offset++) {
    const shardNo = (start + offset) % 16;
    const shard = String(shardNo).padStart(2, "0"); let cursor = cursors[shard];
    for (let pageNo = 0; pageNo < options.maxPagesPerShard && examined < options.maxJobsPerInvocation; pageNo++) {
      const page = await options.store.listDueWinnerReplays(shard, Math.min(options.pageSize, options.maxJobsPerInvocation - examined), cursor);
      for (const replayId of page.replayIds) {
        if (examined >= options.maxJobsPerInvocation) break;
        examined++;
        try { if (await options.store.notifyDueWinnerReplay(replayId)) notified++; } catch { failed++; }
      }
      cursor = page.cursor; if (!cursor) break;
    }
    cursors[shard] = cursor;
  }
  return { examined, notified, failed, cursors, nextStartingShard: (start + 1) % 16 };
}
