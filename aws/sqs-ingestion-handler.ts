import type { IngestionStore, IngestSubmissionCommand } from "../coordinator/core/ingestion-store.ts";
import { isIngestJobEnvelope } from "./dynamo-outbox.ts";

export interface SqsIngestionEvent { Records?: Array<{ messageId?: string; body?: string }>; }
export interface SqsBatchResponse { batchItemFailures: Array<{ itemIdentifier: string }>; }

/** Lambda SQS entry point. Failed or malformed receipt references remain visible for retry/DLQ handling. */
export function createSqsIngestionHandler(store: IngestionStore) {
  return async (event: SqsIngestionEvent): Promise<SqsBatchResponse> => {
    const batchItemFailures: SqsBatchResponse["batchItemFailures"] = [];
    for (const record of event.Records ?? []) {
      const messageId = record.messageId;
      if (!messageId) continue;
      try {
        const payload: unknown = JSON.parse(record.body ?? "");
        if (!isIngestJobEnvelope(payload)) throw new TypeError("invalid INGEST_SUBMISSION envelope");
        const command: IngestSubmissionCommand = { eventId: payload.eventId, submissionId: payload.submissionId, jobId: payload.jobId };
        await store.accept(command);
      } catch {
        batchItemFailures.push({ itemIdentifier: messageId });
      }
    }
    return { batchItemFailures };
  };
}
