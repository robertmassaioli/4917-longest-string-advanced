import type { AssignedInterval, CanonicalUnitResult, DecimalUint } from "../../shared/domain.ts";

/** Values returned by a coordinator port may be local or remote-backed. */
export type Awaitable<T> = T | Promise<T>;

export interface Campaign {
  campaignId: string;
  length: number;
  evaluator: { semanticsRevision: string; buildId: string };
}

export type LeaseOutcome =
  | { status: "leased"; assignment: AssignedInterval; assignments?: AssignedInterval[] }
  | { status: "waiting"; reason?: "reservation-limit" }
  | { status: "exhausted" };

export interface LeaseRequest {
  accountId: string;
  campaignId: string;
  requestId: string;
  requestedCandidates: DecimalUint;
  /** Number of sequential full candidate ranges requested (1–10). */
  requestedRanges?: number;
  leaseDurationMs: number;
  /** Maximum concurrent leased ranges for this account across all sessions. */
  maxOutstandingUnits?: number;
  /** Maximum concurrent candidate IDs for this account across all sessions. */
  maxOutstandingCandidates?: DecimalUint;
  /** Exact client build identity; accepted only when server-certified for this campaign. */
  evaluator?: { semanticsRevision: string; buildId: string };
}

/** User-facing request for candidate work; the application fixes range size and lease duration. */
export interface RequestCandidateRangesInput {
  accountId: string;
  campaignId: string;
  /** Stable across retries of one logical request; use a new ID after a 24-hour expiry grace window. */
  requestId: string;
  /** Number of sequential full candidate ranges requested (1–10). */
  requestedRanges: number;
  /** Maximum concurrent leased ranges for this account across all sessions. */
  maxOutstandingUnits?: number;
  /** Maximum concurrent candidate IDs for this account across all sessions. */
  maxOutstandingCandidates?: DecimalUint;
  evaluator?: { semanticsRevision: string; buildId: string };
}

export interface ReservationLimits {
  maxOutstandingUnits: number;
  maxOutstandingCandidates: DecimalUint;
}

export interface AccountCampaignStatus {
  outstandingLeases: Array<{
    jobId: string;
    interval: { startId: string; endId: string };
    generation: string;
    expiresAt: string;
  }>;
  outstandingCandidates: string;
  outstandingUnits: number;
  submittedCandidates: string;
  /** Opaque account-and-campaign-bound keyset cursor. Pages are current views, not snapshots. */
  nextCursor: string | null;
}

export interface AccountCampaignStatusOptions {
  limit?: number;
  cursor?: string;
}

export interface SubmissionReceipt {
  submissionId: string;
  jobId: string;
  state: "received";
  validation: "pending";
  receivedAt: string;
  result: CanonicalUnitResult;
  /** Set when the range was already settled and compacted; the result was not recorded again (Proposal 046). */
  settled?: true;
}

export interface SubmitUnitResultInput {
  /** Authenticated account identity supplied by the API adapter. */
  accountId?: string;
  submissionId: string;
  assignment: unknown;
  result: unknown;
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
export interface AccountCampaignEvidenceSummary {
  submissionId: string;
  intervalReported: boolean;
  assurance: "unselected";
  winnerCount: number;
}
export interface EvidenceWinnerPage { items: ReportEvidenceStatus["winners"]; nextCursor: string | null; }

export interface AccountCampaignListOptions { limit?: number; cursor?: string; }
export interface AccountCampaignReceiptPage { items: SubmissionReceipt[]; nextCursor: string | null; }
export interface AccountCampaignEvidencePage { items: AccountCampaignEvidenceSummary[]; nextCursor: string | null; }
