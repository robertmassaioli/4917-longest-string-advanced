import type { ReplayResultSlice, ReplayWorkItem } from "../server/local-service.ts";

/** Internal supervisor boundary. This intentionally stays separate from the public ApplicationPort. */
export interface ReplayPort {
  nextPendingIngestion(): { outboxId: string; submissionId: string } | undefined;
  retryIngestion(outboxId: string, error: string): boolean;
  ingestOne(submissionId: string): unknown;
  sweepExpiredLeases(limit?: number): number;
  recoverInterruptedReplays(limit?: number): number;
  claimReplayOne(leaseDurationMs?: number): ReplayWorkItem | undefined;
  readReplayCheckpoint(work: ReplayWorkItem): Promise<Buffer | null>;
  recordReplaySliceDurable(work: ReplayWorkItem, slice: ReplayResultSlice): Promise<"pending" | "replayed" | "rejected">;
  recordReplaySlice(work: ReplayWorkItem, slice: ReplayResultSlice): "pending" | "replayed" | "rejected";
  retryReplay(work: ReplayWorkItem): boolean;
}
