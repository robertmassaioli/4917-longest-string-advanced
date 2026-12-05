import type { ReplayResultSlice, ReplayWorkItem } from "./local-service.ts";

/** Internal supervisor boundary. This intentionally stays separate from the public ApplicationPort. */
export interface ReplayPort {
  pendingOutbox(): Array<{ outboxId: string; kind: string; payload: unknown }>;
  ingestOne(submissionId: string): unknown;
  sweepExpiredRuns(): number;
  recoverInterruptedReplays(limit?: number): number;
  claimReplayOne(leaseDurationMs?: number): ReplayWorkItem | undefined;
  readReplayCheckpoint(work: ReplayWorkItem): Promise<Buffer | null>;
  recordReplaySliceDurable(work: ReplayWorkItem, slice: ReplayResultSlice): Promise<"pending" | "replayed" | "rejected">;
  recordReplaySlice(work: ReplayWorkItem, slice: ReplayResultSlice): "pending" | "replayed" | "rejected";
  retryReplay(work: ReplayWorkItem): boolean;
}
