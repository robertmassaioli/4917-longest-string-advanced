import { createHash } from "node:crypto";
import { GetItemCommand, TransactWriteItemsCommand } from "@aws-sdk/client-dynamodb";
import { canonicalUnitResultBytes, parseAssignedInterval, parseCanonicalUnitResult, type AssignedInterval, type CanonicalUnitResult } from "../shared/domain.ts";
import type { IngestionAcceptance, IngestionStore, IngestSubmissionCommand, VerificationPlanSlice } from "../coordinator/core/ingestion-store.ts";

export interface DynamoIngestionTables {
  jobs: string;
  receipts: string;
  reportedCoverage: string;
  verificationPlans: string;
  verificationClaims: string;
}
export interface DynamoIngestionStoreOptions {
  client: { send(command: unknown): Promise<any> };
  tables: DynamoIngestionTables;
  clock?: () => number;
}

type Item = Record<string, { S?: string; N?: string; BOOL?: boolean }>;
const s = (S: string) => ({ S });
const n = (N: number) => ({ N: String(N) });
const attr = (item: Item | undefined, key: string) => item?.[key]?.S;
function itemNumber(item: Item, key: string): number {
  const raw = item[key]?.N;
  if (!raw || !/^(0|[1-9][0-9]*)$/.test(raw)) throw new Error(`stored ${key} is not a canonical non-negative integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new RangeError(`stored ${key} exceeds safe integer range`);
  return value;
}
function iso(milliseconds: number): string {
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) throw new RangeError("clock must return non-negative safe integer milliseconds");
  return new Date(milliseconds).toISOString();
}
function hash(result: CanonicalUnitResult): string {
  return createHash("sha256").update(canonicalUnitResultBytes(result), "utf8").digest("hex");
}
function required(item: Item | undefined, key: string, label: string): string {
  const value = attr(item, key);
  if (!value) throw new Error(`${label} is missing ${key}`);
  return value;
}
function isConditional(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === "TransactionCanceledException" || name === "ConditionalCheckFailedException" || name === "TransactionConflictException";
}

export class DynamoIngestionStore implements IngestionStore {
  readonly #client: DynamoIngestionStoreOptions["client"];
  readonly #tables: DynamoIngestionTables;
  readonly #clock: () => number;
  constructor(options: DynamoIngestionStoreOptions) {
    for (const [key, table] of Object.entries(options.tables)) if (typeof table !== "string" || !table.trim()) throw new TypeError(`${key} table name is required`);
    if (new Set(Object.values(options.tables)).size !== Object.values(options.tables).length) throw new RangeError("ingestion tables must be distinct");
    this.#client = options.client; this.#tables = options.tables; this.#clock = options.clock ?? Date.now;
  }

  async accept(command: IngestSubmissionCommand): Promise<IngestionAcceptance> {
    if (!command || typeof command.eventId !== "string" || !command.eventId || typeof command.submissionId !== "string" || !command.submissionId ||
        typeof command.jobId !== "string" || !command.jobId || command.eventId !== `ingest:${command.submissionId}`)
      throw new TypeError("invalid INGEST_SUBMISSION command identity");
    const [jobResponse, receiptResponse] = await Promise.all([
      this.#get(this.#tables.jobs, "jobId", command.jobId),
      this.#get(this.#tables.receipts, "submissionId", command.submissionId),
    ]);
    const job = jobResponse.Item as Item | undefined;
    const receipt = receiptResponse.Item as Item | undefined;
    if (!job || !receipt) throw new Error("ingestion receipt or assigned job is missing; retry after durable receipt visibility");
    const accepted = await this.#existing(command, job, receipt);
    if (accepted) return accepted;
    const verified = this.#verify(command, job, receipt);

    const now = this.#clock();
    const planId = `verify:${command.submissionId}`;
    const priorRevision = BigInt(required(job, "revision", "job"));
    const planItem = { planId: s(planId), submissionId: s(command.submissionId), jobId: s(command.jobId),
      winnerCount: n(verified.winners.length), nextWinnerIndex: n(0), state: s(verified.winners.length === 0 ? "COMPLETE" : "PENDING"),
      createdAtMs: n(now), updatedAtMs: n(now) };
    const coverageItem = { jobId: s(command.jobId), submissionId: s(command.submissionId), startId: s(verified.result.interval.startId),
      endId: s(verified.result.interval.endId), outcomesJson: s(JSON.stringify(verified.result.outcomes)),
      bestScore: verified.result.bestScore === null ? { NULL: true } : s(verified.result.bestScore),
      winnerCount: n(verified.winners.length), recordedAtMs: n(now), assurance: s("unselected") };
    try {
      await this.#client.send(new TransactWriteItemsCommand({ TransactItems: [
        { Update: { TableName: this.#tables.jobs, Key: { jobId: s(command.jobId) },
          UpdateExpression: "SET #state = :reported, #revision = :nextRevision",
          ConditionExpression: "#state = :submitted AND #runId = :runId AND #generation = :generation AND #revision = :revision",
          ExpressionAttributeNames: { "#state": "state", "#runId": "runId", "#generation": "generation", "#revision": "revision" },
          ExpressionAttributeValues: { ":reported": s("REPORTED"), ":submitted": s("SUBMITTED"), ":runId": s(verified.assignment.runId),
            ":generation": s(verified.assignment.lease.generation), ":revision": s(priorRevision.toString()), ":nextRevision": s((priorRevision + 1n).toString()) } } },
        { Update: { TableName: this.#tables.receipts, Key: { submissionId: s(command.submissionId) },
          UpdateExpression: "SET #state = :reported, #ingestedAtMs = :now",
          ConditionExpression: "#state = :received AND #jobId = :jobId AND #generation = :generation AND #contentHash = :contentHash",
          ExpressionAttributeNames: { "#state": "state", "#jobId": "jobId", "#generation": "generation", "#contentHash": "contentHash", "#ingestedAtMs": "ingestedAtMs" },
          ExpressionAttributeValues: { ":reported": s("REPORTED"), ":received": s("RECEIVED"), ":jobId": s(command.jobId),
            ":generation": s(verified.assignment.lease.generation), ":contentHash": s(verified.contentHash), ":now": n(now) } } },
        { Put: { TableName: this.#tables.reportedCoverage, Item: coverageItem, ConditionExpression: "attribute_not_exists(jobId)" } },
        { Put: { TableName: this.#tables.verificationPlans, Item: planItem, ConditionExpression: "attribute_not_exists(planId)" } },
      ] }));
    } catch (error) {
      // A lost response is reconciled from the durable state. A competing consumer may
      // also have won the same idempotent transaction while this invocation was running.
      const [jobAfter, receiptAfter] = await Promise.all([
        this.#get(this.#tables.jobs, "jobId", command.jobId), this.#get(this.#tables.receipts, "submissionId", command.submissionId),
      ]);
      const resolved = await this.#existing(command, jobAfter.Item as Item | undefined, receiptAfter.Item as Item | undefined, verified.winners.length);
      if (resolved) return resolved;
      if (isConditional(error)) throw new Error("submitted job or receipt changed before ingestion acceptance", { cause: error });
      throw error;
    }
    return { submissionId: command.submissionId, jobId: command.jobId, reported: true, assurance: "unselected", verificationPlanId: planId, winnerCount: verified.winners.length };
  }

  async expandVerificationPlan(planId: string, limit: number): Promise<VerificationPlanSlice> {
    if (typeof planId !== "string" || !planId) throw new TypeError("planId must be non-empty");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new RangeError("verification slice limit must be between 1 and 20");
    const planResponse = await this.#get(this.#tables.verificationPlans, "planId", planId);
    const plan = planResponse.Item as Item | undefined;
    if (!plan) throw new RangeError("verification plan does not exist");
    const fromIndex = itemNumber(plan, "nextWinnerIndex");
    const totalWinners = itemNumber(plan, "winnerCount");
    if (fromIndex > totalWinners) throw new Error("verification plan cursor exceeds winner count");
    const submissionId = required(plan, "submissionId", "verification plan");
    const jobId = required(plan, "jobId", "verification plan");
    if (fromIndex === totalWinners) return { planId, fromIndex, nextIndex: fromIndex, totalWinners, complete: true };
    const [jobResponse, receiptResponse] = await Promise.all([
      this.#get(this.#tables.jobs, "jobId", jobId), this.#get(this.#tables.receipts, "submissionId", submissionId),
    ]);
    const job = jobResponse.Item as Item | undefined, receipt = receiptResponse.Item as Item | undefined;
    if (!job || !receipt) throw new Error("verification plan receipt or job is missing");
    const verified = this.#verify({ eventId: `ingest:${submissionId}`, submissionId, jobId }, job, receipt, true);
    if (verified.winners.length !== totalWinners) throw new Error("verification plan winner count no longer matches immutable receipt");
    const slice = verified.winners.slice(fromIndex, Math.min(totalWinners, fromIndex + limit));
    const nextIndex = fromIndex + slice.length;
    const transactItems: any[] = slice.map((winner, offset) => ({ Put: {
      TableName: this.#tables.verificationClaims,
      Item: { claimId: s(`${submissionId}:${fromIndex + offset}`), submissionId: s(submissionId), jobId: s(jobId),
        winnerIndex: n(fromIndex + offset), candidateId: s(winner.id), claimedScore: s(winner.score), replayState: s("PENDING") },
      ConditionExpression: "attribute_not_exists(claimId)",
    } }));
    const updatedAt = this.#clock();
    transactItems.push({ Update: { TableName: this.#tables.verificationPlans, Key: { planId: s(planId) },
      UpdateExpression: "SET #cursor = :next, #state = :state, #updated = :now",
      ConditionExpression: "#cursor = :current AND #winnerCount = :total",
      ExpressionAttributeNames: { "#cursor": "nextWinnerIndex", "#state": "state", "#updated": "updatedAtMs", "#winnerCount": "winnerCount" },
      ExpressionAttributeValues: { ":next": n(nextIndex), ":current": n(fromIndex), ":total": n(totalWinners),
        ":state": s(nextIndex === totalWinners ? "COMPLETE" : "PENDING"), ":now": n(updatedAt) },
    } });
    try { await this.#client.send(new TransactWriteItemsCommand({ TransactItems: transactItems })); }
    catch (error) {
      // An ambiguous response is safe: the conditional cursor either advanced with all
      // claims or the entire bounded slice transaction did not commit.
      if (!isConditional(error)) {
        const after = await this.#get(this.#tables.verificationPlans, "planId", planId);
        const cursor = after.Item && itemNumber(after.Item as Item, "nextWinnerIndex");
        if (cursor === nextIndex) return { planId, fromIndex, nextIndex, totalWinners, complete: nextIndex === totalWinners };
      }
      throw error;
    }
    return { planId, fromIndex, nextIndex, totalWinners, complete: nextIndex === totalWinners };
  }

  async #get(table: string, keyName: string, key: string): Promise<any> {
    return this.#client.send(new GetItemCommand({ TableName: table, Key: { [keyName]: s(key) }, ConsistentRead: true }));
  }

  #verify(command: IngestSubmissionCommand, job: Item, receipt: Item, allowReported = false): { assignment: AssignedInterval; result: CanonicalUnitResult; winners: CanonicalUnitResult["winners"]; contentHash: string } {
    const jobState = required(job, "state", "job"), receiptState = required(receipt, "state", "receipt");
    if (required(job, "jobId", "job") !== command.jobId || required(receipt, "submissionId", "receipt") !== command.submissionId ||
        required(receipt, "jobId", "receipt") !== command.jobId || (jobState !== "SUBMITTED" && !(allowReported && jobState === "REPORTED")) ||
        (receiptState !== "RECEIVED" && !(allowReported && receiptState === "REPORTED")))
      throw new RangeError("receipt no longer matches its immutable submitted assignment");
    const generation = required(job, "generation", "job");
    if (required(receipt, "generation", "receipt") !== generation) throw new RangeError("receipt generation differs from submitted job");
    const assignment = parseAssignedInterval({ protocolVersion: 1, kind: "assigned-interval", jobId: command.jobId,
      campaignId: required(job, "campaignId", "job"), runId: required(job, "runId", "job"), length: Number(required(job, "length", "job")),
      interval: { startId: required(job, "startId", "job"), endId: required(job, "endId", "job") },
      lease: { generation, token: required(job, "leaseToken", "job"), expiresAt: iso(itemNumber(job, "leaseExpiresAtMs")) },
      evaluator: { semanticsRevision: required(job, "semanticsRevision", "job"), buildId: required(job, "buildId", "job") } });
    const resultJson = required(receipt, "resultJson", "receipt");
    let parsed: any;
    try { parsed = JSON.parse(resultJson); } catch { throw new Error("stored receipt resultJson is malformed"); }
    const { validation: _validation, ...wire } = parsed ?? {};
    if (JSON.stringify(parsed?.validation) !== JSON.stringify({ report: "reported", winnerReplay: "pending", assurance: "unselected" }))
      throw new RangeError("stored receipt validation state is not the expected unselected ingestion state");
    const result = parseCanonicalUnitResult(wire, assignment);
    const contentHash = required(receipt, "contentHash", "receipt");
    if (!/^[a-f0-9]{64}$/.test(contentHash) || hash(result) !== contentHash) throw new RangeError("stored receipt canonical content or hash failed ingestion recheck");
    if (resultJson !== JSON.stringify({ ...result, validation: parsed.validation })) throw new RangeError("stored receipt JSON is not canonical");
    return { assignment, result, winners: result.winners, contentHash };
  }

  async #existing(command: IngestSubmissionCommand, job?: Item, receipt?: Item, winnerCount?: number): Promise<IngestionAcceptance | undefined> {
    if (attr(job, "state") !== "REPORTED" || attr(receipt, "state") !== "REPORTED") return undefined;
    const coverage = await this.#get(this.#tables.reportedCoverage, "jobId", command.jobId);
    const plan = await this.#get(this.#tables.verificationPlans, "planId", `verify:${command.submissionId}`);
    const c = coverage.Item as Item | undefined, p = plan.Item as Item | undefined;
    if (attr(c, "submissionId") !== command.submissionId || !p || attr(p, "submissionId") !== command.submissionId)
      throw new RangeError("reported job has conflicting coverage or verification plan");
    this.#verify(command, job!, receipt!, true);
    const count = itemNumber(p, "winnerCount");
    if (winnerCount !== undefined && count !== winnerCount) throw new RangeError("verification plan conflicts with immutable receipt winner count");
    return { submissionId: command.submissionId, jobId: command.jobId, reported: true, assurance: "unselected",
      verificationPlanId: `verify:${command.submissionId}`, winnerCount: count };
  }
}
