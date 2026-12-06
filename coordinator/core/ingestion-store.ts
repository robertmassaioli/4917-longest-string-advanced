import type { Awaitable } from "./contracts.ts";
import type { VerificationPlanStore } from "./verification-plan.ts";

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

/** Acceptance is constant-size; winner expansion is explicitly a separate bounded operation. */
export interface IngestionStore extends VerificationPlanStore {
  accept(command: IngestSubmissionCommand): Awaitable<IngestionAcceptance>;
}
