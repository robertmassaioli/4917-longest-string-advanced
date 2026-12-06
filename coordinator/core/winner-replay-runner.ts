import { createHash } from "node:crypto";
import { validateObjectRef, type ObjectRef } from "./object-store.ts";
import type { WinnerReplayClaim, WinnerReplayExecutor, WinnerReplayObjectStore, WinnerReplayOutcome, WinnerReplaySlice, WinnerReplayStore } from "./winner-replay.ts";

export const MAX_WINNER_REPLAY_CHECKPOINT_BYTES = 32 * 1024 * 1024;

function decimal(value: string, name: string, maximum = (1n << 64n) - 1n): string {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new TypeError(`${name} must be a canonical decimal integer`);
  const parsed = BigInt(value);
  if (parsed > maximum) throw new RangeError(`${name} exceeds its allowed range`);
  return parsed.toString();
}

function verifyBytes(ref: ObjectRef, bytes: Uint8Array): void {
  if (bytes.byteLength !== ref.length || createHash("sha256").update(bytes).digest("hex") !== ref.sha256)
    throw new Error("replay checkpoint failed immutable content verification");
}

function validateSlice(slice: WinnerReplaySlice): WinnerReplaySlice {
  if (!slice || !["pending", "halted", "cycle", "error"].includes(slice.status)) throw new TypeError("replay executor returned an invalid status");
  decimal(slice.actualScore, "actualScore");
  decimal(slice.steps, "steps", 1n << 64n);
  if (slice.status === "pending") {
    if (!(slice.checkpoint instanceof Uint8Array) || slice.checkpoint.byteLength < 1 || slice.checkpoint.byteLength > MAX_WINNER_REPLAY_CHECKPOINT_BYTES)
      throw new RangeError("pending replay requires a non-empty checkpoint within the 32 MiB limit");
  } else if (slice.checkpoint !== undefined) throw new TypeError("terminal replay slices cannot include checkpoints");
  return slice;
}

/** Executes at most one deterministic native slice and commits it through a fenced store. */
export async function runWinnerReplayOne(options: {
  replayId: string;
  leaseMs: number;
  store: WinnerReplayStore;
  objects: WinnerReplayObjectStore;
  executor: WinnerReplayExecutor;
}): Promise<"idle" | WinnerReplayOutcome> {
  if (!Number.isSafeInteger(options.leaseMs) || options.leaseMs < 1) throw new RangeError("replay leaseMs must be a positive safe integer");
  const claim = await options.store.claimWinnerReplay(options.replayId, options.leaseMs);
  if (!claim) return "idle";
  let checkpoint: Uint8Array | null = null;
  let slice: WinnerReplaySlice;
  let checkpointRef: ObjectRef | undefined;
  try {
    if (claim.checkpointPointer) {
      const ref = validateObjectRef(claim.checkpointPointer);
      checkpoint = await options.objects.read(ref);
      verifyBytes(ref, checkpoint);
    }
    if (!options.executor.buildId || !options.executor.semanticsRevision || options.executor.semanticsRevision !== claim.semanticsRevision)
      throw new Error("configured replay executor does not support this trusted semantics revision");
    slice = validateSlice({ ...await options.executor.runSlice({ replayId: claim.replayId,
      semanticsRevision: claim.semanticsRevision, length: claim.length, candidateId: claim.candidateId,
      claimedScore: claim.claimedScore, generation: claim.generation, checkpoint }), executorBuildId: options.executor.buildId });
    if (slice.status === "pending") {
      const bytes = slice.checkpoint!;
      checkpointRef = validateObjectRef(await options.objects.put(bytes));
      // Some object stores accept immutable puts but may return a malformed identity.
      verifyBytes(checkpointRef, bytes);
    }
  } catch (error) {
    // Checkpoint reads and native execution are infrastructure work. They never imply
    // that the candidate was invalid; keep the claim recoverable with bounded retry.
    await options.store.deferWinnerReplay(claim, error instanceof Error ? error.message : String(error)).catch(() => undefined);
    throw error;
  }
  return options.store.commitWinnerReplaySlice(claim, slice, checkpointRef);
}
