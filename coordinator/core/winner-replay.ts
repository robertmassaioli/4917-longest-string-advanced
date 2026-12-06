import type { ObjectRef } from "./object-store.ts";

/** Decimal counters are strings so replay identity and fencing remain uint64 safe. */
export interface WinnerReplayClaim {
  replayId: string;
  semanticsRevision: string;
  sourceEvaluatorBuildId: string;
  length: number;
  candidateId: string;
  claimedScore: string;
  generation: string;
  revision: string;
  checkpointRevision: string;
  checkpointPointer: ObjectRef | null;
  token: string;
  leaseUntilMs: number;
}

export interface WinnerReplaySlice {
  status: "pending" | "halted" | "cycle" | "error";
  actualScore: string;
  steps: string;
  checkpoint?: Uint8Array;
  /** Trusted runtime build used for this slice; set by the runner from its configured executor. */
  executorBuildId: string;
}

export type WinnerReplayOutcome = "pending" | "replayed" | "rejected";

export interface WinnerReplayStore {
  claimWinnerReplay(replayId: string, leaseMs: number): Promise<WinnerReplayClaim | null>;
  commitWinnerReplaySlice(claim: WinnerReplayClaim, slice: WinnerReplaySlice, checkpoint?: ObjectRef): Promise<WinnerReplayOutcome>;
  deferWinnerReplay(claim: WinnerReplayClaim, failure: string): Promise<void>;
  listDueWinnerReplays(shard: string, limit: number, cursor?: Record<string, unknown>): Promise<{ replayIds: string[]; cursor?: Record<string, unknown> }>;
  notifyDueWinnerReplay(replayId: string): Promise<boolean>;
}

export interface WinnerReplayExecutor {
  /** Server-owned native evaluator identity, independent from browser supplied provenance. */
  semanticsRevision: string;
  buildId: string;
  runSlice(input: Omit<WinnerReplayClaim, "token" | "leaseUntilMs" | "revision" | "checkpointRevision" | "checkpointPointer"> & { checkpoint: Uint8Array | null }): Promise<Omit<WinnerReplaySlice, "executorBuildId">>;
}

export interface WinnerReplayObjectStore {
  read(ref: ObjectRef): Promise<Uint8Array>;
  put(bytes: Uint8Array): Promise<ObjectRef>;
}
