import { GetItemCommand, QueryCommand } from "@aws-sdk/client-dynamodb";
import { parseCanonicalUnitResult } from "../../shared/domain.ts";
import type { EvidenceWinnerPage, RunEvidencePage, RunEvidenceSummary, RunListOptions, RunReceiptPage, SubmissionReceipt } from "../../coordinator/core/contracts.ts";

type Attr = { S?: string; N?: string; NULL?: boolean };
type Item = Record<string, Attr>;
const s = (S: string) => ({ S });
const str = (item: Item | undefined, key: string) => item?.[key]?.S;
function pageLimit(limit?: number): number {
  if (limit === undefined) return 100;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("run list page size must be a positive safe integer");
  return Math.min(limit, 100);
}
function cursorEncode(runId: string, kind: "receipts" | "evidence", sortKey: string): string {
  return Buffer.from(JSON.stringify({ v: 1, runId, kind, sortKey }), "utf8").toString("base64url");
}
function cursorDecode(runId: string, kind: "receipts" | "evidence", cursor?: string): string | undefined {
  if (cursor === undefined) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<string, unknown>;
    if (parsed.v !== 1 || parsed.runId !== runId || parsed.kind !== kind || typeof parsed.sortKey !== "string" || !parsed.sortKey) throw new Error();
    return parsed.sortKey;
  } catch { throw new RangeError("run list cursor is invalid or belongs to another run/list"); }
}
function winnerCursorEncode(submissionId: string, sortKey: string): string {
  return Buffer.from(JSON.stringify({ v: 1, submissionId, sortKey }), "utf8").toString("base64url");
}
function winnerCursorDecode(submissionId: string, cursor?: string): string | undefined {
  if (cursor === undefined) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<string, unknown>;
    if (parsed.v !== 1 || parsed.submissionId !== submissionId || typeof parsed.sortKey !== "string" || !parsed.sortKey) throw new Error();
    return parsed.sortKey;
  } catch { throw new RangeError("evidence winner cursor is invalid or belongs to another submission"); }
}
function required(item: Item, key: string): string {
  const value = str(item, key);
  if (value === undefined) throw new Error(`stored run read item is missing ${key}`);
  return value;
}
function replayState(value: string): EvidenceWinnerPage["items"][number]["replayState"] {
  if (value === "QUEUED" || value === "PENDING_CONTINUATION" || value === "PENDING") return "queued";
  if (value === "RUNNING") return "running";
  if (value === "REPLAYED") return "replayed";
  if (value === "REJECTED") return "rejected";
  throw new Error(`unknown replay state ${value}`);
}

export interface DynamoRunReadModelOptions {
  client: { send(command: unknown): Promise<any> };
  tables: { runs: string; receipts: string; reportedCoverage: string; verificationClaims: string; replayJobs: string };
  receiptsByRunIndex: string;
  evidenceByRunIndex: string;
  claimsBySubmissionIndex: string;
}

/** Bounded, run-keyed receipt/evidence reads. GSI entries are hints and are strongly reread. */
export class DynamoRunReadModel {
  readonly #client: DynamoRunReadModelOptions["client"];
  readonly #tables: DynamoRunReadModelOptions["tables"];
  readonly #receiptsIndex: string;
  readonly #evidenceIndex: string;
  readonly #claimsIndex: string;
  constructor(options: DynamoRunReadModelOptions) {
    for (const [name, table] of Object.entries(options.tables)) if (!table?.trim()) throw new TypeError(`${name} table name is required`);
    for (const index of [options.receiptsByRunIndex, options.evidenceByRunIndex, options.claimsBySubmissionIndex])
      if (!index?.trim()) throw new TypeError("receipt/evidence read indexes are required");
    this.#client = options.client; this.#tables = options.tables; this.#receiptsIndex = options.receiptsByRunIndex;
    this.#evidenceIndex = options.evidenceByRunIndex; this.#claimsIndex = options.claimsBySubmissionIndex;
  }

  async listRunReceipts(runId: string, options: RunListOptions = {}): Promise<RunReceiptPage> {
    const limit = pageLimit(options.limit), after = cursorDecode(runId, "receipts", options.cursor);
    const queried = await this.#client.send(new QueryCommand({ TableName: this.#tables.receipts, IndexName: this.#receiptsIndex,
      KeyConditionExpression: after ? "#run = :run AND #sort > :after" : "#run = :run",
      ExpressionAttributeNames: { "#run": "receiptRunId", ...(after ? { "#sort": "receiptSortKey" } : {}) },
      ExpressionAttributeValues: { ":run": s(runId), ...(after ? { ":after": s(after) } : {}) }, ScanIndexForward: true, Limit: limit + 1 }));
    const hints = (queried.Items ?? []) as Item[], hasMore = hints.length > limit, page = hints.slice(0, limit);
    const items: SubmissionReceipt[] = [];
    for (const hint of page) {
      const submissionId = required(hint, "submissionId");
      const reread = await this.#get(this.#tables.receipts, "submissionId", submissionId);
      const item = reread as Item | undefined;
      if (!item || str(item, "runId") !== runId || str(item, "receiptSortKey") !== str(hint, "receiptSortKey")) continue;
      const storedResult = JSON.parse(required(item, "resultJson"));
      // Validation is coordinator-owned receipt metadata, not part of the
      // canonical worker result accepted by parseCanonicalUnitResult.
      const { validation: _validation, ...result } = storedResult;
      const assignment = { protocolVersion: 1, kind: "assigned-interval", jobId: required(item, "jobId"),
        campaignId: result.campaignId, runId, length: result.length, interval: result.interval,
        lease: { generation: result.leaseGeneration, token: "stored-receipt", expiresAt: "1970-01-01T00:00:00.000Z" }, evaluator: result.evaluator };
      items.push({ submissionId, jobId: required(item, "jobId"), contentHash: required(item, "contentHash"),
        state: "received", validation: "pending", receivedAt: required(item, "receivedAt"), result: parseCanonicalUnitResult(result, assignment) });
    }
    const last = page.at(-1), sortKey = last && str(last, "receiptSortKey");
    return { items, nextCursor: hasMore && sortKey ? cursorEncode(runId, "receipts", sortKey) : null };
  }

  async listRunEvidence(runId: string, options: RunListOptions = {}): Promise<RunEvidencePage> {
    const limit = pageLimit(options.limit), after = cursorDecode(runId, "evidence", options.cursor);
    const queried = await this.#client.send(new QueryCommand({ TableName: this.#tables.reportedCoverage, IndexName: this.#evidenceIndex,
      KeyConditionExpression: after ? "#run = :run AND #sort > :after" : "#run = :run",
      ExpressionAttributeNames: { "#run": "evidenceRunId", ...(after ? { "#sort": "evidenceSortKey" } : {}) },
      ExpressionAttributeValues: { ":run": s(runId), ...(after ? { ":after": s(after) } : {}) }, ScanIndexForward: true, Limit: limit + 1 }));
    const hints = (queried.Items ?? []) as Item[], hasMore = hints.length > limit, page = hints.slice(0, limit);
    const items: RunEvidenceSummary[] = [];
    for (const hint of page) {
      const jobId = required(hint, "jobId"), submissionId = required(hint, "submissionId");
      const item = await this.#get(this.#tables.reportedCoverage, "jobId", jobId) as Item | undefined;
      if (!item || str(item, "runId") !== runId || str(item, "submissionId") !== submissionId ||
          str(item, "evidenceSortKey") !== str(hint, "evidenceSortKey")) continue;
      items.push(this.#evidenceSummary(item));
    }
    const last = page.at(-1), sortKey = last && str(last, "evidenceSortKey");
    return { items, nextCursor: hasMore && sortKey ? cursorEncode(runId, "evidence", sortKey) : null };
  }

  async pendingIngestionCount(runId: string): Promise<number> {
    const run = await this.#get(this.#tables.runs, "runId", runId) as Item | undefined;
    if (!run) throw new RangeError("run does not exist");
    const raw = run.pendingIngestionCount?.N;
    if (raw === undefined || !/^(0|[1-9][0-9]*)$/.test(raw) || !Number.isSafeInteger(Number(raw)))
      throw new Error("stored pendingIngestionCount is invalid");
    return Number(raw);
  }

  async listEvidenceWinners(runId: string, submissionId: string, options: RunListOptions = {}): Promise<EvidenceWinnerPage> {
    const receipt = await this.#get(this.#tables.receipts, "submissionId", submissionId) as Item | undefined;
    if (!receipt || str(receipt, "runId") !== runId) throw new RangeError("submission evidence does not exist for this run");
    return this.#winnerPage(submissionId, options);
  }

  #evidenceSummary(coverage: Item): RunEvidenceSummary {
    const countValue = coverage.winnerCount?.N ?? "0";
    if (!/^(0|[1-9][0-9]*)$/.test(countValue) || !Number.isSafeInteger(Number(countValue))) throw new Error("stored evidence winnerCount is invalid");
    return { submissionId: required(coverage, "submissionId"), intervalReported: true, assurance: "unselected", winnerCount: Number(countValue) };
  }

  async #winnerPage(submissionId: string, options: RunListOptions): Promise<EvidenceWinnerPage> {
    const limit = pageLimit(options.limit), after = winnerCursorDecode(submissionId, options.cursor);
    const queried = await this.#client.send(new QueryCommand({ TableName: this.#tables.verificationClaims, IndexName: this.#claimsIndex,
      KeyConditionExpression: after ? "#submission = :submission AND #sort > :after" : "#submission = :submission",
      ExpressionAttributeNames: { "#submission": "submissionId", ...(after ? { "#sort": "winnerSortKey" } : {}) },
      ExpressionAttributeValues: { ":submission": s(submissionId), ...(after ? { ":after": s(after) } : {}) },
      ScanIndexForward: true, Limit: limit + 1 }));
    const hints = (queried.Items ?? []) as Item[], hasMore = hints.length > limit, page = hints.slice(0, limit);
    const winners: EvidenceWinnerPage["items"] = [];
    for (const hint of page) {
      const claimId = required(hint, "claimId"), claim = await this.#get(this.#tables.verificationClaims, "claimId", claimId) as Item | undefined;
      if (!claim || str(claim, "submissionId") !== submissionId || str(claim, "winnerSortKey") !== str(hint, "winnerSortKey")) continue;
      const replay = await this.#get(this.#tables.replayJobs, "replayId", required(claim, "replayId")) as Item | undefined;
      if (!replay) throw new Error("evidence replay job is missing");
      winners.push({ candidateId: required(claim, "candidateId"), claimedScore: required(claim, "claimedScore"),
        replayState: replayState(required(replay, "state")), actualScore: str(replay, "actualScore") ?? null });
    }
    const last = page.at(-1), sortKey = last && str(last, "winnerSortKey");
    return { items: winners, nextCursor: hasMore && sortKey ? winnerCursorEncode(submissionId, sortKey) : null };
  }

  async #get(table: string, keyName: string, value: string): Promise<Item | undefined> {
    const result = await this.#client.send(new GetItemCommand({ TableName: table, Key: { [keyName]: s(value) }, ConsistentRead: true }));
    return result.Item as Item | undefined;
  }
}
