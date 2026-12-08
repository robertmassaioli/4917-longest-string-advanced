import type { AssignedInterval, CanonicalUnitResult, DecimalUint } from "../../shared/domain.ts";

/** Values returned by a coordinator port may be local or remote-backed. */
export type Awaitable<T> = T | Promise<T>;

export interface GuestSession {
  guestId: string;
  createdAt: string;
}

export interface Campaign {
  campaignId: string;
  length: number;
  evaluator: { semanticsRevision: string; buildId: string };
}

export type RunStopCondition =
  | { kind: "manual" }
  | { kind: "count" }
  | { kind: "duration"; durationMs: number }
  | { kind: "deadline"; deadlineAt: string };

export interface Run {
  runId: string;
  guestId: string;
  campaignId: string;
  candidateAllowance: DecimalUint;
  allocatedCandidates: DecimalUint;
  state: "created" | "active" | "paused" | "stopped" | "expired" | "completed";
  createdAt: string;
  stopCondition: RunStopCondition;
  expiresAt: string | null;
}

export interface CreateRunInput {
  runId: string;
  guestId: string;
  campaignId: string;
  candidateAllowance?: DecimalUint;
  stopCondition?: RunStopCondition;
}

export type LeaseOutcome =
  | { status: "leased"; assignment: AssignedInterval; assignments?: AssignedInterval[] }
  | { status: "waiting"; reason?: "reservation-limit" }
  | { status: "exhausted" | "paused" | "stopped" | "expired" };

export interface LeaseRequest {
  runId: string;
  requestId: string;
  requestedCandidates: DecimalUint;
  /** Number of sequential full candidate ranges requested (1–10). */
  requestedRanges?: number;
  leaseDurationMs: number;
  /** Stable account identity used to enforce account-wide concurrent range limits. */
  reservationOwnerId?: string;
  /** Adapter-enforced per-run cap for newly issued concurrent units. */
  maxOutstandingUnits?: number;
  /** Adapter-enforced per-run cap for newly issued concurrent candidate IDs. */
  maxOutstandingCandidates?: DecimalUint;
}

export interface LeaseRenewalRequest {
  runId: string;
  requestId: string;
  assignment: AssignedInterval;
  leaseDurationMs: number;
}

export type LeaseRenewalOutcome =
  | { status: "renewed"; assignment: AssignedInterval }
  | { status: "waiting" | "paused" | "stopped" | "expired" | "stale" };

export interface ReservationLimits {
  maxOutstandingUnits: number;
  maxOutstandingCandidates: DecimalUint;
}

export interface RunStatus {
  outstandingLeases: Array<{
    jobId: string;
    interval: { startId: string; endId: string };
    generation: string;
    expiresAt: string;
  }>;
  outstandingCandidates: string;
  outstandingUnits: number;
  submittedCandidates: string;
  /** Opaque run-bound keyset cursor. Pages are current views, not snapshots. */
  nextCursor: string | null;
}

export interface RunStatusOptions {
  limit?: number;
  cursor?: string;
}

export interface SubmissionReceipt {
  submissionId: string;
  jobId: string;
  contentHash: string;
  state: "received";
  validation: "pending";
  receivedAt: string;
  result: CanonicalUnitResult;
}

export interface SubmitUnitResultInput {
  submissionId: string;
  assignment: unknown;
  result: unknown;
  contentHash: string;
}

export interface ReportEvidenceStatus {
  submissionId: string;
  intervalReported: boolean;
  assurance: "unselected";
  winnerCount: number;
  winners: Array<{
    candidateId: string;
    claimedScore: string;
    replayState: "queued" | "running" | "replayed" | "rejected";
    actualScore: string | null;
  }>;
  winnersNextCursor: string | null;
}
/** Bounded run-list representation; winner details are available through the winner page endpoint. */
export interface RunEvidenceSummary {
  submissionId: string;
  intervalReported: boolean;
  assurance: "unselected";
  winnerCount: number;
}
export interface EvidenceWinnerPage { items: ReportEvidenceStatus["winners"]; nextCursor: string | null; }

export interface RunListOptions { limit?: number; cursor?: string; }
export interface RunReceiptPage { items: SubmissionReceipt[]; nextCursor: string | null; }
export interface RunEvidencePage { items: RunEvidenceSummary[]; nextCursor: string | null; }

/**
 * Public application boundary used by the HTTP adapter. It intentionally
 * excludes persistence handles, transaction callbacks, replay checkpoints,
 * outbox payloads, and policy/credit decisions.
 */
export interface ApplicationPort {
  createGuestSession(tokenHash: string, guestId: string): Awaitable<GuestSession>;
  guestForTokenHash(tokenHash: string): Awaitable<string | undefined>;
  createRun(input: CreateRunInput): Awaitable<Run>;
  getRun(runId: string): Awaitable<Run | undefined>;
  runStatus(runId: string, options?: RunStatusOptions): Awaitable<RunStatus>;
  pauseRun(runId: string): Awaitable<Run>;
  resumeRun(runId: string): Awaitable<Run>;
  stopRun(runId: string): Awaitable<Run>;
  leaseOutcome(input: LeaseRequest): Awaitable<LeaseOutcome>;
  renewLease(input: LeaseRenewalRequest): Awaitable<LeaseRenewalOutcome>;
  submit(input: SubmitUnitResultInput): Awaitable<SubmissionReceipt>;
  listRunReceipts(runId: string, options?: RunListOptions): Awaitable<RunReceiptPage>;
  listRunEvidence(runId: string, options?: RunListOptions): Awaitable<RunEvidencePage>;
  listEvidenceWinners(runId: string, submissionId: string, options?: RunListOptions): Awaitable<EvidenceWinnerPage>;
  pendingIngestionCount(runId: string): Awaitable<number>;
}
