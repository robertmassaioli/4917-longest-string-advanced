import { parseAssignedInterval, parseCanonicalUnitResult, type AssignedInterval, type CanonicalUnitResult } from "../../shared/domain.ts";
import type { Awaitable, SubmissionReceipt } from "./contracts.ts";

/** Canonical command passed across storage adapters after wire validation. */
export interface ReceiptCommand {
  submissionId: string;
  ownerId: string;
  assignment: AssignedInterval;
  result: CanonicalUnitResult;
  contentHash: string;
}

export interface ReceiptStore {
  receive(command: ReceiptCommand): Awaitable<SubmissionReceipt>;
}

export interface ReceiptHash {
  (result: CanonicalUnitResult, assignment: AssignedInterval): string;
}

/** Validate and canonicalize the receipt payload before any storage operation. */
export function prepareReceiptCommand(
  input: { submissionId: unknown; ownerId: unknown; assignment: unknown; result: unknown },
  hash: ReceiptHash,
): ReceiptCommand {
  if (typeof input.submissionId !== "string" || input.submissionId.length === 0)
    throw new TypeError("submissionId must be a non-empty string");
  if (typeof input.ownerId !== "string" || input.ownerId.length === 0)
    throw new TypeError("ownerId must be a non-empty string");
  const assignment = parseAssignedInterval(input.assignment);
  const result = parseCanonicalUnitResult(input.result, assignment);
  return { submissionId: input.submissionId, ownerId: input.ownerId, assignment, result,
    contentHash: hash(result, assignment) };
}
