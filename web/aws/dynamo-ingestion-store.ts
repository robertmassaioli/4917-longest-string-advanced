import { createHash, randomUUID } from "node:crypto";
import { GetItemCommand, QueryCommand, TransactWriteItemsCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { canonicalUnitResultBytes, parseAssignedInterval, parseCanonicalUnitResult, type AssignedInterval, type CanonicalUnitResult } from "../../shared/domain.ts";
import type { IngestionAcceptance, IngestionStore, IngestSubmissionCommand } from "../../coordinator/core/ingestion-store.ts";
import type { VerificationPlanClaim, VerificationPlanDuePage, VerificationPlanPage } from "../../coordinator/core/verification-plan.ts";

export interface DynamoIngestionTables {
  runs: string;
  jobs: string;
  receipts: string;
  reportedCoverage: string;
  verificationPlans: string;
  verificationClaims: string;
  replayJobs: string;
  outbox: string;
}
export interface DynamoIngestionStoreOptions {
  client: { send(command: unknown): Promise<any> };
  tables: DynamoIngestionTables;
  verificationPlanPendingIndex: string;
  clock?: () => number;
  token?: () => string;
}

type Item = Record<string, { S?: string; N?: string; BOOL?: boolean }>;
const s = (S: string) => ({ S });
const n = (N: number) => ({ N: String(N) });
const shardFor = (key: string) => String(createHash("sha256").update(key, "utf8").digest()[0] % 16).padStart(2, "0");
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
  readonly #token: () => string;
  readonly #planIndex: string;
  constructor(options: DynamoIngestionStoreOptions) {
    for (const [key, table] of Object.entries(options.tables)) if (typeof table !== "string" || !table.trim()) throw new TypeError(`${key} table name is required`);
    if (new Set(Object.values(options.tables)).size !== Object.values(options.tables).length) throw new RangeError("ingestion tables must be distinct");
    if (!options.verificationPlanPendingIndex?.trim()) throw new TypeError("verification plan pending index is required");
    this.#client = options.client; this.#tables = options.tables; this.#clock = options.clock ?? Date.now;
    this.#token = options.token ?? randomUUID;
    this.#planIndex = options.verificationPlanPendingIndex;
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
    const planningEventId = `plan:${planId}`;
    const planningEnvelope = { version: 1, eventId: planningEventId, kind: "EXPAND_VERIFICATION_PLAN", planId };
    const planItem = { planId: s(planId), submissionId: s(command.submissionId), jobId: s(command.jobId),
      winnerCount: n(verified.winners.length), nextWinnerIndex: n(0), state: s(verified.winners.length === 0 ? "COMPLETE" : "PENDING"),
      contentHash: s(verified.contentHash), semanticsRevision: s(verified.assignment.evaluator.semanticsRevision),
      evaluatorBuildId: s(verified.assignment.evaluator.buildId), browserBuildId: s(verified.result.evaluator.buildId),
      generation: s("0"), revision: s("0"), dueAtMs: n(now), pendingShard: s(shardFor(planId)), pendingDueAtMs: n(now),
      createdAtMs: n(now), updatedAtMs: n(now) };
    const planningOutbox = this.#outboxItem(planningEventId, "EXPAND_VERIFICATION_PLAN", planningEnvelope, now);
    const coverageItem = { jobId: s(command.jobId), submissionId: s(command.submissionId), runId: s(verified.assignment.runId),
      evidenceRunId: s(verified.assignment.runId), evidenceSortKey: s(`${iso(now)}#${command.submissionId}`),
      startId: s(verified.result.interval.startId),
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
          UpdateExpression: "SET #state = :reported, #ingestedAtMs = :now REMOVE #ingestPendingShard, #ingestPendingDue",
          ConditionExpression: "#state = :received AND #jobId = :jobId AND #generation = :generation AND #contentHash = :contentHash",
          ExpressionAttributeNames: { "#state": "state", "#jobId": "jobId", "#generation": "generation", "#contentHash": "contentHash", "#ingestedAtMs": "ingestedAtMs", "#ingestPendingShard": "ingestPendingShard", "#ingestPendingDue": "ingestPendingDueAtMs" },
          ExpressionAttributeValues: { ":reported": s("REPORTED"), ":received": s("RECEIVED"), ":jobId": s(command.jobId),
            ":generation": s(verified.assignment.lease.generation), ":contentHash": s(verified.contentHash), ":now": n(now) } } },
        { Update: { TableName: this.#tables.runs, Key: { runId: s(verified.assignment.runId) },
          UpdateExpression: "ADD #pendingIngestion :minusOne",
          ConditionExpression: "#pendingIngestion > :zero",
          ExpressionAttributeNames: { "#pendingIngestion": "pendingIngestionCount" },
          ExpressionAttributeValues: { ":minusOne": n(-1), ":zero": n(0) } } },
        { Put: { TableName: this.#tables.reportedCoverage, Item: coverageItem, ConditionExpression: "attribute_not_exists(jobId)" } },
        { Put: { TableName: this.#tables.verificationPlans, Item: planItem, ConditionExpression: "attribute_not_exists(planId)" } },
        { Put: { TableName: this.#tables.outbox, Item: planningOutbox, ConditionExpression: "attribute_not_exists(outboxId)" } },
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

  async claimVerificationPlan(planId: string, leaseMs: number): Promise<VerificationPlanClaim | null> {
    if (typeof planId !== "string" || !planId) throw new TypeError("planId must be non-empty");
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new RangeError("leaseMs must be a positive safe integer");
    const response = await this.#get(this.#tables.verificationPlans, "planId", planId);
    const plan = response.Item as Item | undefined;
    if (!plan || attr(plan, "state") === "COMPLETE") return null;
    const now = this.#clock(), due = itemNumber(plan, "pendingDueAtMs");
    if (due > now) return null;
    const oldGeneration = required(plan, "generation", "verification plan");
    if (!/^(0|[1-9][0-9]*)$/.test(oldGeneration)) throw new Error("verification plan generation is not canonical decimal");
    const generation = (BigInt(oldGeneration) + 1n).toString(), token = this.#token(), leaseUntilMs = now + leaseMs;
    if (!Number.isSafeInteger(leaseUntilMs)) throw new RangeError("planner lease deadline exceeds safe integer range");
    try {
      await this.#client.send(new UpdateItemCommand({ TableName: this.#tables.verificationPlans, Key: { planId: s(planId) },
        UpdateExpression: "SET #state = :expanding, #generation = :generation, #token = :token, #lease = :lease, #pendingDue = :lease",
        ConditionExpression: "#generation = :old AND #due <= :now AND (#state = :pending OR (#state = :expanding AND #lease <= :now))",
        ExpressionAttributeNames: { "#state": "state", "#generation": "generation", "#token": "executionToken", "#lease": "executionLeaseUntilMs", "#pendingDue": "pendingDueAtMs", "#due": "dueAtMs" },
        ExpressionAttributeValues: { ":expanding": s("EXPANDING"), ":pending": s("PENDING"), ":generation": s(generation), ":old": s(oldGeneration),
          ":token": s(token), ":lease": n(leaseUntilMs), ":now": n(now) } }));
    } catch (error) { if (isConditional(error)) return null; throw error; }
    return { planId, generation, token, leaseUntilMs, contentHash: required(plan, "contentHash", "verification plan"),
      semanticsRevision: required(plan, "semanticsRevision", "verification plan"), evaluatorBuildId: required(plan, "evaluatorBuildId", "verification plan") };
  }

  async expandVerificationPlan(claim: VerificationPlanClaim, limit: number, retry = 0): Promise<VerificationPlanPage> {
    if (!claim || typeof claim.planId !== "string" || !claim.planId) throw new TypeError("a live verification plan claim is required");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new RangeError("verification slice limit must be between 1 and 20");
    const planResponse = await this.#get(this.#tables.verificationPlans, "planId", claim.planId);
    const plan = planResponse.Item as Item | undefined;
    if (!plan) throw new RangeError("verification plan does not exist");
    if (attr(plan, "state") !== "EXPANDING" || attr(plan, "executionToken") !== claim.token || attr(plan, "generation") !== claim.generation ||
        itemNumber(plan, "executionLeaseUntilMs") <= this.#clock() || attr(plan, "contentHash") !== claim.contentHash ||
        attr(plan, "semanticsRevision") !== claim.semanticsRevision || attr(plan, "evaluatorBuildId") !== claim.evaluatorBuildId)
      throw new RangeError("verification plan claim is stale or immutable binding changed");
    const fromIndex = itemNumber(plan, "nextWinnerIndex");
    const totalWinners = itemNumber(plan, "winnerCount");
    if (fromIndex > totalWinners) throw new Error("verification plan cursor exceeds winner count");
    const submissionId = required(plan, "submissionId", "verification plan");
    const jobId = required(plan, "jobId", "verification plan");
    if (fromIndex === totalWinners) return { planId: claim.planId, fromIndex, nextIndex: fromIndex, totalWinners, complete: true };
    const [jobResponse, receiptResponse] = await Promise.all([
      this.#get(this.#tables.jobs, "jobId", jobId), this.#get(this.#tables.receipts, "submissionId", submissionId),
    ]);
    const job = jobResponse.Item as Item | undefined, receipt = receiptResponse.Item as Item | undefined;
    if (!job || !receipt) throw new Error("verification plan receipt or job is missing");
    const verified = this.#verify({ eventId: `ingest:${submissionId}`, submissionId, jobId }, job, receipt, true);
    if (verified.winners.length !== totalWinners || verified.contentHash !== claim.contentHash || verified.assignment.evaluator.semanticsRevision !== claim.semanticsRevision ||
        verified.assignment.evaluator.buildId !== claim.evaluatorBuildId) throw new Error("verification plan winner count or evaluator binding no longer matches immutable receipt");
    const slice = verified.winners.slice(fromIndex, Math.min(totalWinners, fromIndex + limit));
    const nextIndex = fromIndex + slice.length;
    const updatedAt = this.#clock();
    const transactItems: any[] = [];
    for (let offset = 0; offset < slice.length; offset++) {
      const winner = slice[offset], index = fromIndex + offset;
      const replayId = this.#replayId(verified.assignment.evaluator.semanticsRevision, verified.assignment.length, winner.id, winner.score);
      const replay = await this.#get(this.#tables.replayJobs, "replayId", replayId);
      const exists = !!replay.Item;
      transactItems.push({ Put: {
      TableName: this.#tables.verificationClaims,
      Item: { claimId: s(`${submissionId}:${index}`), submissionId: s(submissionId), jobId: s(jobId), replayId: s(replayId),
        winnerIndex: n(index), winnerSortKey: s(String(index).padStart(10, "0")), candidateId: s(winner.id), claimedScore: s(winner.score), replayState: s("PENDING") },
      ConditionExpression: "attribute_not_exists(claimId)",
      } });
      if (!exists) {
        const replayEventId = `replay:${replayId}:0`;
        const replayItem = { replayId: s(replayId), semanticsRevision: s(verified.assignment.evaluator.semanticsRevision), sourceEvaluatorBuildId: s(verified.assignment.evaluator.buildId), length: n(verified.assignment.length),
          candidateId: s(winner.id), claimedScore: s(winner.score), state: s("QUEUED"), generation: s("0"), revision: s("0"),
          dueAtMs: n(updatedAt), pendingShard: s(shardFor(replayId)), pendingDueAtMs: n(updatedAt),
          checkpointPointer: s(""), checkpointRevision: s("0"), failureCount: n(0), createdAtMs: n(updatedAt), updatedAtMs: n(updatedAt) };
        const envelope = { version: 1, eventId: replayEventId, kind: "RUN_WINNER_REPLAY", replayId };
        transactItems.push({ Put: { TableName: this.#tables.replayJobs, Item: replayItem, ConditionExpression: "attribute_not_exists(replayId)" } });
        transactItems.push({ Put: { TableName: this.#tables.outbox, Item: this.#outboxItem(replayEventId, "RUN_WINNER_REPLAY", envelope, updatedAt), ConditionExpression: "attribute_not_exists(outboxId)" } });
      }
    }
    transactItems.push({ Update: { TableName: this.#tables.verificationPlans, Key: { planId: s(claim.planId) },
      UpdateExpression: "SET #cursor = :next, #state = :state, #updated = :now, #revision = :nextRevision, #due = :due, #pendingDue = :due REMOVE #token, #lease",
      ConditionExpression: "#cursor = :current AND #winnerCount = :total AND #generation = :generation AND #revision = :revision AND #token = :token AND #lease > :now AND #contentHash = :contentHash",
      ExpressionAttributeNames: { "#cursor": "nextWinnerIndex", "#state": "state", "#updated": "updatedAtMs", "#winnerCount": "winnerCount", "#generation": "generation", "#revision": "revision", "#token": "executionToken", "#lease": "executionLeaseUntilMs", "#contentHash": "contentHash", "#due": "dueAtMs", "#pendingDue": "pendingDueAtMs" },
      ExpressionAttributeValues: { ":next": n(nextIndex), ":current": n(fromIndex), ":total": n(totalWinners),
        ":state": s(nextIndex === totalWinners ? "COMPLETE" : "PENDING"), ":now": n(updatedAt), ":generation": s(claim.generation),
        ":revision": s(required(plan, "revision", "verification plan")), ":nextRevision": s((BigInt(required(plan, "revision", "verification plan")) + 1n).toString()),
        ":token": s(claim.token), ":contentHash": s(claim.contentHash), ":due": n(updatedAt) },
    } });
    try { await this.#client.send(new TransactWriteItemsCommand({ TransactItems: transactItems })); }
    catch (error) {
      // An ambiguous response is safe: the conditional cursor either advanced with all
      // claims or the entire bounded slice transaction did not commit.
      if (!isConditional(error)) {
      const after = await this.#get(this.#tables.verificationPlans, "planId", claim.planId);
        const cursor = after.Item && itemNumber(after.Item as Item, "nextWinnerIndex");
        if (cursor !== undefined && cursor >= nextIndex && attr(after.Item as Item, "contentHash") === claim.contentHash &&
            cursor <= totalWinners && attr(after.Item as Item, "semanticsRevision") === claim.semanticsRevision && attr(after.Item as Item, "evaluatorBuildId") === claim.evaluatorBuildId)
          return { planId: claim.planId, fromIndex, nextIndex: cursor, totalWinners, complete: cursor === totalWinners };
      } else if (retry < 2) {
        const after = await this.#get(this.#tables.verificationPlans, "planId", claim.planId);
        const current = after.Item as Item | undefined;
        if (current && itemNumber(current, "nextWinnerIndex") === fromIndex && attr(current, "contentHash") === claim.contentHash &&
            attr(current, "executionToken") === claim.token && attr(current, "generation") === claim.generation &&
            itemNumber(current, "executionLeaseUntilMs") > this.#clock())
          return this.expandVerificationPlan(claim, limit, retry + 1);
      }
      throw error;
    }
    return { planId: claim.planId, fromIndex, nextIndex, totalWinners, complete: nextIndex === totalWinners };
  }

  async listDueVerificationPlans(shard: string, limit: number, cursor?: Record<string, unknown>): Promise<VerificationPlanDuePage> {
    if (!/^\d{2}$/.test(shard)) throw new TypeError("plan shard must be two decimal digits");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new RangeError("limit must be between 1 and 1000");
    const response = await this.#client.send(new QueryCommand({ TableName: this.#tables.verificationPlans, IndexName: this.#planIndex,
      KeyConditionExpression: "#shard = :shard AND #due <= :now", FilterExpression: "#state <> :complete",
      ExpressionAttributeNames: { "#shard": "pendingShard", "#due": "pendingDueAtMs", "#state": "state" },
      ExpressionAttributeValues: { ":shard": s(shard), ":now": n(this.#clock()), ":complete": s("COMPLETE") }, Limit: limit,
      ExclusiveStartKey: cursor }));
    return { planIds: ((response.Items ?? []) as Item[]).map(item => attr(item, "planId")).filter((id): id is string => !!id),
      cursor: response.LastEvaluatedKey };
  }

  async #get(table: string, keyName: string, key: string): Promise<any> {
    return this.#client.send(new GetItemCommand({ TableName: table, Key: { [keyName]: s(key) }, ConsistentRead: true }));
  }

  #replayId(semanticsRevision: string, length: number, candidateId: string, claimedScore: string): string {
    const canonicalTuple = JSON.stringify([semanticsRevision, length, candidateId, claimedScore]);
    return `replay:${createHash("sha256").update(canonicalTuple, "utf8").digest("hex")}`;
  }

  #outboxItem(eventId: string, kind: string, payload: unknown, now: number): Record<string, any> {
    return { outboxId: s(eventId), eventId: s(eventId), kind: s(kind), payloadJson: s(JSON.stringify(payload)), createdAtMs: n(now),
      dispatchState: s("PENDING"), generation: s("0"), dueAtMs: n(now), failureCount: n(0), pendingShard: s(shardFor(eventId)), pendingDueAtMs: n(now) };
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
