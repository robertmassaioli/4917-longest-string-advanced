import { QueryCommand } from "@aws-sdk/client-dynamodb";
import { shardFor, type OutboxCursor } from "./dynamo-outbox.ts";

const n = (N: number) => ({ N: String(N) });
const s = (S: string) => ({ S });
type Item = Record<string, { S?: string; N?: string }>;

export interface IngestionRecoveryPort {
  rearmIngestion(submissionId: string, jobId: string): Promise<boolean>;
}

/** Recovers deterministic ingestion events whose SQS delivery aged out after DISPATCHED. */
export async function runIngestionRepair(options: {
  client: { send(command: unknown): Promise<any> };
  receiptsTable: string;
  pendingIndex: string;
  outbox: IngestionRecoveryPort;
  clock?: () => number;
  pageSize: number;
  maxPagesPerShard: number;
  maxReceiptsPerInvocation: number;
  cursors?: Record<string, OutboxCursor | undefined>;
}) {
  if (!options.receiptsTable || !options.pendingIndex || !Number.isSafeInteger(options.pageSize) || options.pageSize < 1 || options.pageSize > 1000 ||
      !Number.isSafeInteger(options.maxPagesPerShard) || options.maxPagesPerShard < 1 ||
      !Number.isSafeInteger(options.maxReceiptsPerInvocation) || options.maxReceiptsPerInvocation < 1 || options.maxReceiptsPerInvocation > 10_000)
    throw new RangeError("ingestion recovery bounds and receipt index are required");
  const clock = options.clock ?? Date.now;
  const cursors = { ...(options.cursors ?? {}) };
  let examined = 0, rearmed = 0, failed = 0;
  // Rotate the first shard on each invocation so a hot low-numbered shard cannot starve others.
  const startingShard = Number(cursors.__nextStartingShard?.ExclusiveStartKey?.shardNumber ?? 0) % 16;
  for (let offset = 0; offset < 16 && examined < options.maxReceiptsPerInvocation; offset++) {
    const shardNo = (startingShard + offset) % 16;
    const shard = String(shardNo).padStart(2, "0");
    let cursor = cursors[shard];
    for (let pageNo = 0; pageNo < options.maxPagesPerShard && examined < options.maxReceiptsPerInvocation; pageNo++) {
      const page = await options.client.send(new QueryCommand({ TableName: options.receiptsTable, IndexName: options.pendingIndex,
        KeyConditionExpression: "#shard = :shard AND #pendingDue <= :now",
        ExpressionAttributeNames: { "#shard": "ingestPendingShard", "#pendingDue": "ingestPendingDueAtMs" },
        ExpressionAttributeValues: { ":shard": s(shard), ":now": n(clock()) },
        Limit: Math.min(options.pageSize, options.maxReceiptsPerInvocation - examined), ExclusiveStartKey: cursor?.ExclusiveStartKey }));
      for (const item of (page.Items ?? []) as Item[]) {
        examined++;
        const submissionId = item.submissionId?.S, jobId = item.jobId?.S;
        if (!submissionId || !jobId || item.state?.S !== "RECEIVED" || shardFor(`ingest:${submissionId}`) !== shard) continue;
        try { if (await options.outbox.rearmIngestion(submissionId, jobId)) rearmed++; }
        catch { failed++; }
      }
      // DynamoDB's LEK is required even when a page contains no eligible rows.
      cursor = page.LastEvaluatedKey ? { ExclusiveStartKey: page.LastEvaluatedKey } : undefined;
      if (!cursor) break;
    }
    cursors[shard] = cursor;
  }
  cursors.__nextStartingShard = { ExclusiveStartKey: { shardNumber: (startingShard + 1) % 16 } };
  return { examined, rearmed, failed, cursors };
}
