import type { Awaitable } from "./contracts.ts";

/** Durable command carried by the existing SQS INGEST_SUBMISSION envelope. */
export interface IngestSubmissionCommand {
  eventId: string;
  submissionId: string;
  jobId: string;
}

export interface IngestionAcceptance {
  submissionId: string;
  jobId: string;
  reported: true;
  assurance: "unselected";
  verificationPlanId: string;
  winnerCount: number;
}

export interface VerificationPlanSlice {
  planId: string;
  fromIndex: number;
  nextIndex: number;
  totalWinners: number;
  complete: boolean;
}

/** Acceptance is constant-size; winner expansion is explicitly a separate bounded operation. */
export interface IngestionStore {
  accept(command: IngestSubmissionCommand): Awaitable<IngestionAcceptance>;
  expandVerificationPlan(planId: string, limit: number): Awaitable<VerificationPlanSlice>;
}
