import type { CandidateRangeValidationPort } from "./candidate-range-validation-port.ts";
import type {
  CreateRunInput,
  EvidenceWinnerPage,
  GuestSession,
  LeaseOutcome,
  LeaseRequest,
  Run,
  RunEvidencePage,
  RunListOptions,
  RunReceiptPage,
  RunStatus,
  RunStatusOptions,
  RequestCandidateRangesInput,
  SubmissionReceipt,
  SubmitUnitResultInput,
} from "./contracts.ts";
import type { Awaitable } from "./contracts.ts";

/**
 * Framework-independent application boundary for the candidate-range workflow.
 * HTTP, command-line tools, and tests call these use cases without depending
 * on Hono, a Node HTTP server, or SQLite implementation details.
 */
export interface ApplicationPort extends CandidateRangeValidationPort {
  createGuestSession(tokenHash: string, guestId: string): Awaitable<GuestSession>;
  guestForTokenHash(tokenHash: string): Awaitable<string | undefined>;
  createRun(input: CreateRunInput): Awaitable<Run>;
  getRun(runId: string): Awaitable<Run | undefined>;
  runStatus(runId: string, options?: RunStatusOptions): Awaitable<RunStatus>;
  pauseRun(runId: string): Awaitable<Run>;
  resumeRun(runId: string): Awaitable<Run>;
  stopRun(runId: string): Awaitable<Run>;
  leaseOutcome(input: LeaseRequest): Awaitable<LeaseOutcome>;
  requestCandidateRanges(input: RequestCandidateRangesInput): Awaitable<LeaseOutcome>;
  submit(input: SubmitUnitResultInput): Awaitable<SubmissionReceipt>;
  listRunReceipts(runId: string, options?: RunListOptions): Awaitable<RunReceiptPage>;
  listRunEvidence(runId: string, options?: RunListOptions): Awaitable<RunEvidencePage>;
  listEvidenceWinners(runId: string, submissionId: string, options?: RunListOptions): Awaitable<EvidenceWinnerPage>;
  pendingIngestionCount(runId: string): Awaitable<number>;
}
