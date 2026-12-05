import type { ReplayResultSlice, ReplayWorkItem } from "./local-service.ts";

/** Internal supervisor boundary. This intentionally stays separate from the public ApplicationPort. */
export interface ReplayPort {
  pendingOutbox(): Array<{ outboxId: string; kind: string; payload: unknown }>;
  ingestOne(submissionId: string): unknown;
  sweepExpiredRuns(): number;
  recoverInterruptedReplays(limit?: number): number;
  claimReplayOne(leaseDurationMs?: number): ReplayWorkItem | undefined;
  recordReplaySlice(work: ReplayWorkItem, slice: ReplayResultSlice): "pending" | "replayed" | "rejected";
  retryReplay(work: ReplayWorkItem): boolean;
}
