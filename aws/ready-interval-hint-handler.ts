import { isReadyIntervalEnvelope, type ReadyIntervalEnvelope } from "./dynamo-outbox.ts";
import type { DynamoRangeLeaseStore } from "./dynamo-range-lease-store.ts";

export interface ReadyIntervalHintEvent { Records?: Array<{ messageId: string; body: string }> }
export interface ReadyIntervalHintResult { batchItemFailures: Array<{ itemIdentifier: string }> }

/** A queue record is only a hint: durable READY rows decide staleness, and current hints need an explicit committed consumer. */
export function createReadyIntervalHintHandler(options: {
  store: Pick<DynamoRangeLeaseStore, "readyHintState">;
  consumeCurrent: (envelope: ReadyIntervalEnvelope) => Promise<"committed" | "retry">;
}) {
  return async (event: ReadyIntervalHintEvent): Promise<ReadyIntervalHintResult> => {
    const batchItemFailures: ReadyIntervalHintResult["batchItemFailures"] = [];
    for (const record of event.Records ?? []) {
      try {
        const envelope: unknown = JSON.parse(record.body);
        if (!isReadyIntervalEnvelope(envelope)) throw new TypeError("invalid READY_INTERVAL message");
        if (await options.store.readyHintState(envelope) === "stale") continue;
        if (await options.consumeCurrent(envelope) === "committed") continue;
      } catch { /* malformed/transient failures remain visible for retry or operator review */ }
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
    return { batchItemFailures };
  };
}
