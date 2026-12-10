import type { CreateRunInput, RunStopCondition } from "./contracts.ts";
import { CANDIDATE_RANGE_SIZE, candidateSpaceSize, parseDecimalUint } from "../../shared/domain.ts";

export interface NormalizedRunCreateInput {
  runId: string;
  accountId: string;
  campaignId: string;
  candidateAllowance: string;
  stopCondition: RunStopCondition;
  createdAtMs: number;
  /** Omitted for manual/count runs, matching the optional persisted expiry field. */
  expiresAtMs?: number;
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) throw new TypeError(`${label} must be a non-empty string`);
  return value;
}

function isoTime(milliseconds: number): string {
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) throw new RangeError("clock must return non-negative safe integer milliseconds");
  return new Date(milliseconds).toISOString();
}

/** Shared local/AWS validation for creating an inert run from an immutable campaign length. */
export function normalizeRunCreateInput(input: CreateRunInput, campaignLength: number, createdAtMs: number): NormalizedRunCreateInput {
  const runId = requireText(input.runId, "runId");
  const accountId = requireText(input.accountId, "accountId");
  const campaignId = requireText(input.campaignId, "campaignId");
  const capacity = candidateSpaceSize(campaignLength);
  const candidateAllowance = input.candidateAllowance === undefined
    ? capacity
    : parseDecimalUint(input.candidateAllowance, "candidateAllowance", capacity);
  if (candidateAllowance === 0n) throw new RangeError("candidateAllowance must be positive");
  if (campaignLength === 16 && candidateAllowance % CANDIDATE_RANGE_SIZE !== 0n) {
    throw new RangeError("length-16 candidateAllowance must be a whole number of nine-nibble candidate ranges");
  }
  isoTime(createdAtMs);

  const stopCondition = input.stopCondition ?? { kind: "manual" as const };
  if (!stopCondition || typeof stopCondition !== "object") throw new TypeError("stopCondition must be a tagged object");
  if (stopCondition.kind === "duration") {
    if (!Number.isSafeInteger(stopCondition.durationMs) || stopCondition.durationMs <= 0 ||
        !Number.isSafeInteger(createdAtMs + stopCondition.durationMs)) {
      throw new RangeError("durationMs must be a positive safe integer that fits the server clock");
    }
    return { runId, accountId, campaignId, candidateAllowance: candidateAllowance.toString(), stopCondition,
      createdAtMs, expiresAtMs: createdAtMs + stopCondition.durationMs };
  }
  if (stopCondition.kind === "deadline") {
    const parsed = Date.parse(stopCondition.deadlineAt);
    if (!Number.isFinite(parsed) || parsed <= createdAtMs || isoTime(parsed) !== stopCondition.deadlineAt) {
      throw new RangeError("deadlineAt must be a future canonical ISO-8601 UTC timestamp");
    }
    return { runId, accountId, campaignId, candidateAllowance: candidateAllowance.toString(), stopCondition,
      createdAtMs, expiresAtMs: parsed };
  }
  if (stopCondition.kind !== "manual" && stopCondition.kind !== "count") {
    throw new RangeError("stopCondition.kind must be manual, count, duration, or deadline");
  }
  return { runId, accountId, campaignId, candidateAllowance: candidateAllowance.toString(), stopCondition, createdAtMs };
}
