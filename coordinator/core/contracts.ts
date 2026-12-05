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
  | { status: "leased"; assignment: AssignedInterval }
  | { status: "waiting" | "exhausted" | "paused" | "stopped" | "expired" };

export interface LeaseRequest {
  runId: string;
  requestId: string;
  requestedCandidates: DecimalUint;
  leaseDurationMs: number;
}

export interface RunStatus {
  outstandingLeases: Array<{
    jobId: string;
    interval: { startId: string; endId: string };
    generation: string;
    expiresAt: string;
  }>;
  outstandingCandidates: string;
  submittedCandidates: string;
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
  winners: Array<{
    candidateId: string;
    claimedScore: string;
    replayState: "queued" | "running" | "replayed" | "rejected";
    actualScore: string | null;
  }>;
}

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
  runStatus(runId: string): Awaitable<RunStatus>;
  pauseRun(runId: string): Awaitable<Run>;
  resumeRun(runId: string): Awaitable<Run>;
  stopRun(runId: string): Awaitable<Run>;
  leaseOutcome(input: LeaseRequest): Awaitable<LeaseOutcome>;
  submit(input: SubmitUnitResultInput): Awaitable<SubmissionReceipt>;
  listRunReceipts(runId: string): Awaitable<SubmissionReceipt[]>;
  listRunEvidence(runId: string): Awaitable<ReportEvidenceStatus[]>;
  pendingIngestionCount(runId: string): Awaitable<number>;
}
