import { createHash, randomUUID } from "node:crypto";
import { GetItemCommand, QueryCommand, TransactWriteItemsCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { validateObjectRef, type ObjectRef } from "../../coordinator/core/object-store.ts";
import type { WinnerReplayClaim, WinnerReplayOutcome, WinnerReplaySlice, WinnerReplayStore } from "../../coordinator/core/winner-replay.ts";

export interface DynamoWinnerReplayOptions {
  client: { send(command: unknown): Promise<any> };
  replayJobs: string;
  outbox: string;
  pendingIndex: string;
  clock?: () => number;
  token?: () => string;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  continuationDelayMs?: number;
  queueRetryMs?: number;
}

type Item = Record<string, { S?: string; N?: string }>;
const s = (S: string) => ({ S }); const n = (N: number) => ({ N: String(N) });
const str = (item: Item, key: string) => item[key]?.S;
const num = (item: Item, key: string) => {
  const raw = item[key]?.N;
  if (!raw || !/^(0|[1-9][0-9]*)$/.test(raw)) throw new Error(`stored ${key} is not a canonical non-negative integer`);
  const value = Number(raw); if (!Number.isSafeInteger(value)) throw new RangeError(`stored ${key} exceeds safe integer range`); return value;
};
const shardFor = (key: string) => String(createHash("sha256").update(key, "utf8").digest()[0] % 16).padStart(2, "0");
const isConditional = (error: unknown) => ["ConditionalCheckFailedException", "TransactionCanceledException", "TransactionConflictException"].includes((error as any)?.name);
function canonicalDecimal(value: string, name: string, max = (1n << 64n) - 1n): string {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new TypeError(`${name} must be canonical decimal`);
  const parsed = BigInt(value); if (parsed > max) throw new RangeError(`${name} exceeds range`); return parsed.toString();
}
function parseClaim(item: Item): WinnerReplayClaim {
  const pointer = str(item, "checkpointPointer") ?? "";
  let checkpointPointer: ObjectRef | null = null;
  if (pointer) {
    let parsed: unknown; try { parsed = JSON.parse(pointer); } catch { throw new Error("stored replay checkpoint pointer is malformed"); }
    checkpointPointer = validateObjectRef(parsed);
  }
  const lengthRaw = item.length?.N;
  if (!lengthRaw || !/^(0|[1-9][0-9]*)$/.test(lengthRaw)) throw new Error("stored replay length is invalid");
  const length = Number(lengthRaw); if (!Number.isSafeInteger(length) || length < 0) throw new RangeError("stored replay length is out of range");
  return { replayId: required(item, "replayId"), semanticsRevision: required(item, "semanticsRevision"), length,
    sourceEvaluatorBuildId: str(item, "sourceEvaluatorBuildId") ?? "legacy-unrecorded",
    candidateId: canonicalDecimal(required(item, "candidateId"), "candidateId"), claimedScore: canonicalDecimal(required(item, "claimedScore"), "claimedScore"),
    generation: canonicalDecimal(required(item, "generation"), "generation"), revision: canonicalDecimal(required(item, "revision"), "revision"),
    checkpointRevision: canonicalDecimal(required(item, "checkpointRevision"), "checkpointRevision"), checkpointPointer,
    token: required(item, "executionToken"), leaseUntilMs: num(item, "executionLeaseUntilMs") };
}
function required(item: Item, key: string): string { const v = str(item, key); if (!v) throw new Error(`stored replay job is missing ${key}`); return v; }
function failureCount(item: Item): number {
  const raw = item.failureCount?.N ?? "0";
  if (!/^(0|[1-9][0-9]*)$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error("stored replay failureCount is invalid");
  return Number(raw);
}

export class DynamoWinnerReplayStore implements WinnerReplayStore {
  readonly #client: DynamoWinnerReplayOptions["client"]; readonly #jobs: string; readonly #outbox: string; readonly #index: string;
  readonly #clock: () => number; readonly #token: () => string; readonly #base: number; readonly #max: number; readonly #continuationDelay: number; readonly #queueRetry: number;
  constructor(options: DynamoWinnerReplayOptions) {
    if (!options.replayJobs.trim() || !options.outbox.trim() || !options.pendingIndex.trim()) throw new TypeError("replay jobs, outbox and pending index are required");
    this.#client = options.client; this.#jobs = options.replayJobs; this.#outbox = options.outbox; this.#index = options.pendingIndex;
    this.#clock = options.clock ?? Date.now; this.#token = options.token ?? randomUUID;
    this.#base = options.baseBackoffMs ?? 1_000; this.#max = options.maxBackoffMs ?? 15 * 60_000;
    this.#continuationDelay = options.continuationDelayMs ?? 60_000;
    this.#queueRetry = options.queueRetryMs ?? 60_000;
    if (!Number.isSafeInteger(this.#base) || this.#base < 1 || !Number.isSafeInteger(this.#max) || this.#max < this.#base)
      throw new RangeError("replay backoff bounds are invalid");
    if (!Number.isSafeInteger(this.#continuationDelay) || this.#continuationDelay < 1) throw new RangeError("continuation delay must be positive");
    if (!Number.isSafeInteger(this.#queueRetry) || this.#queueRetry < 1) throw new RangeError("queue retry interval must be positive");
  }

  async claimWinnerReplay(replayId: string, leaseMs: number): Promise<WinnerReplayClaim | null> {
    if (!replayId || !Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new RangeError("replay id and positive lease duration are required");
    const now = this.#clock(); const response = await this.#get(replayId); const item = response.Item as Item | undefined;
    if (!item || !["QUEUED", "RUNNING"].includes(str(item, "state") ?? "") || num(item, "dueAtMs") > now) return null;
    const oldGeneration = canonicalDecimal(required(item, "generation"), "generation");
    const generation = (BigInt(oldGeneration) + 1n).toString(), token = this.#token(), leaseUntilMs = now + leaseMs;
    if (!Number.isSafeInteger(leaseUntilMs)) throw new RangeError("replay lease deadline exceeds safe integer range");
    try {
      await this.#client.send(new UpdateItemCommand({ TableName: this.#jobs, Key: { replayId: s(replayId) },
        UpdateExpression: "SET #state = :running, #generation = :generation, #token = :token, #lease = :lease, #attempts = if_not_exists(#attempts, :zero) + :one, #pendingDue = :lease",
        ConditionExpression: "#generation = :old AND #revision = :revision AND #due <= :now AND (#state = :queued OR (#state = :running AND #lease <= :now))",
        ExpressionAttributeNames: { "#state": "state", "#generation": "generation", "#revision": "revision", "#token": "executionToken", "#lease": "executionLeaseUntilMs", "#due": "dueAtMs", "#attempts": "attempts", "#pendingDue": "pendingDueAtMs" },
        ExpressionAttributeValues: { ":running": s("RUNNING"), ":queued": s("QUEUED"), ":generation": s(generation), ":old": s(oldGeneration), ":token": s(token),
          ":revision": s(required(item, "revision")), ":lease": n(leaseUntilMs), ":now": n(now), ":zero": n(0), ":one": n(1) } }));
    } catch (error) { if (isConditional(error)) return null; throw error; }
    const claimed = { ...item, state: s("RUNNING"), generation: s(generation), executionToken: s(token), executionLeaseUntilMs: n(leaseUntilMs) };
    return parseClaim(claimed);
  }

  async commitWinnerReplaySlice(claim: WinnerReplayClaim, slice: WinnerReplaySlice, checkpoint?: ObjectRef): Promise<WinnerReplayOutcome> {
    const actualScore = canonicalDecimal(slice.actualScore, "actualScore"), steps = canonicalDecimal(slice.steps, "steps", 1n << 64n);
    if (slice.status === "pending" && !checkpoint) throw new TypeError("pending replay requires an immutable checkpoint reference");
    if (slice.status !== "pending" && checkpoint) throw new TypeError("terminal replay cannot persist a checkpoint");
    const now = this.#clock(); const nextRevision = (BigInt(claim.revision) + 1n).toString();
    const nextCheckpointRevision = (BigInt(claim.checkpointRevision) + (slice.status === "pending" || slice.status === "halted" || slice.status === "cycle" ? 1n : 0n)).toString();
    const verified = slice.status === "halted" && actualScore === claim.claimedScore;
    const retryable = slice.status === "pending" || slice.status === "error";
    const nextState = retryable ? "PENDING_CONTINUATION" : verified ? "REPLAYED" : "REJECTED";
    const update = retryable
      ? "SET #state = :state, #revision = :nextRevision, #checkpointRevision = :nextCheckpointRevision, #checkpointPointer = :pointer, #due = :due, #readyAt = :due, #pendingDue = :due, #pendingShard = :shard, #updated = :now, #steps = :steps, #lastExecutorBuild = :executorBuild, #failureCount = :failures REMOVE #token, #lease"
      : "SET #state = :state, #revision = :nextRevision, #checkpointRevision = :nextCheckpointRevision, #actual = :actual, #steps = :steps, #termination = :termination, #updated = :now, #executorBuild = :executorBuild REMOVE #token, #lease, #pendingDue, #pendingShard, #checkpointPointer";
    const names: Record<string, string> = { "#state": "state", "#revision": "revision", "#checkpointRevision": "checkpointRevision",
      "#updated": "updatedAtMs", "#steps": "steps", "#token": "executionToken", "#lease": "executionLeaseUntilMs" };
    if (retryable) Object.assign(names, { "#checkpointPointer": "checkpointPointer", "#due": "dueAtMs", "#pendingDue": "pendingDueAtMs",
      "#pendingShard": "pendingShard", "#readyAt": "readyAtMs", "#failureCount": "failureCount", "#lastExecutorBuild": "lastExecutorBuildId" });
    else Object.assign(names, { "#checkpointPointer": "checkpointPointer", "#pendingShard": "pendingShard", "#pendingDue": "pendingDueAtMs",
      "#actual": "actualScore", "#termination": "termination", "#executorBuild": "executorBuildId" });
    const failures = retryable ? (slice.status === "error" ? failureCount((await this.#get(claim.replayId)).Item as Item) + 1 : 0) : 0;
    const delay = slice.status === "error" ? Math.min(this.#max, this.#base * 2 ** Math.min(failures - 1, 30)) : this.#continuationDelay;
    const due = now + delay;
    if (!Number.isSafeInteger(due)) throw new RangeError("replay continuation due time exceeds safe integer range");
    const values: Record<string, any> = { ":state": s(nextState), ":nextRevision": s(nextRevision), ":nextCheckpointRevision": s(nextCheckpointRevision),
      ":now": n(now), ":steps": s(steps) };
    if (retryable) Object.assign(values, { ":pointer": s(slice.status === "pending" ? JSON.stringify(validateObjectRef(checkpoint)) : claim.checkpointPointer ? JSON.stringify(claim.checkpointPointer) : ""),
      ":due": n(due), ":shard": s(shardFor(claim.replayId)), ":failures": n(failures), ":executorBuild": s(slice.executorBuildId) });
    else Object.assign(values, { ":actual": s(actualScore), ":termination": s(slice.status), ":executorBuild": s(slice.executorBuildId) });
    const sourceBuildCondition = claim.sourceEvaluatorBuildId === "legacy-unrecorded" ? "attribute_not_exists(#sourceBuild)" : "#sourceBuild = :sourceBuild";
    const commitValues: Record<string, any> = { ...values, ":running": s("RUNNING"), ":generation": s(claim.generation), ":revision": s(claim.revision), ":checkpointRevision": s(claim.checkpointRevision),
      ":token": s(claim.token), ":semantics": s(claim.semanticsRevision), ":length": n(claim.length), ":candidate": s(claim.candidateId), ":claimed": s(claim.claimedScore) };
    if (claim.sourceEvaluatorBuildId !== "legacy-unrecorded") commitValues[":sourceBuild"] = s(claim.sourceEvaluatorBuildId);
    const updateAction = { Update: { TableName: this.#jobs, Key: { replayId: s(claim.replayId) }, UpdateExpression: update,
      ConditionExpression: `#state = :running AND #generation = :generation AND #revision = :revision AND #checkpointRevision = :checkpointRevision AND #token = :token AND #lease > :now AND #semantics = :semantics AND ${sourceBuildCondition} AND #length = :length AND #candidate = :candidate AND #claimed = :claimed`,
      ExpressionAttributeNames: { ...names, "#generation": "generation", "#token": "executionToken", "#lease": "executionLeaseUntilMs", "#semantics": "semanticsRevision", "#sourceBuild": "sourceEvaluatorBuildId", "#length": "length", "#candidate": "candidateId", "#claimed": "claimedScore" },
      ExpressionAttributeValues: commitValues } };
    const actions: any[] = [updateAction];
    try { await this.#client.send(new TransactWriteItemsCommand({ TransactItems: actions })); }
    catch (error) {
      if (!isConditional(error)) {
        const after = (await this.#get(claim.replayId)).Item as Item | undefined;
        if (after && str(after, "semanticsRevision") === claim.semanticsRevision && str(after, "candidateId") === claim.candidateId &&
            BigInt(str(after, "revision") ?? "0") >= BigInt(nextRevision) && str(after, "state") !== "RUNNING") return verified ? "replayed" : retryable ? "pending" : "rejected";
      }
      throw error;
    }
    return verified ? "replayed" : retryable ? "pending" : "rejected";
  }

  async deferWinnerReplay(claim: WinnerReplayClaim, failure: string): Promise<void> {
    const now = this.#clock();
    const response = await this.#get(claim.replayId); const item = response.Item as Item | undefined; if (!item) return;
    if (str(item, "state") !== "RUNNING" || str(item, "generation") !== claim.generation || str(item, "executionToken") !== claim.token ||
        num(item, "executionLeaseUntilMs") <= now || str(item, "revision") !== claim.revision || str(item, "checkpointRevision") !== claim.checkpointRevision) return;
    const failures = failureCount(item) + 1; const delay = Math.min(this.#max, this.#base * 2 ** Math.min(failures - 1, 30));
    const nextRevision = (BigInt(claim.revision) + 1n).toString(); const due = now + delay;
    await this.#client.send(new UpdateItemCommand({ TableName: this.#jobs, Key: { replayId: s(claim.replayId) }, UpdateExpression: "SET #state = :continuation, #revision = :nextRevision, #due = :due, #readyAt = :due, #pendingDue = :due, #pendingShard = :shard, #failureCount = :failures, #lastFailure = :failure, #updated = :now REMOVE #token, #lease",
        ConditionExpression: "#state = :running AND #generation = :generation AND #revision = :revision AND #checkpointRevision = :checkpointRevision AND #token = :token AND #lease > :now",
        ExpressionAttributeNames: { "#state": "state", "#revision": "revision", "#due": "dueAtMs", "#readyAt": "readyAtMs", "#pendingDue": "pendingDueAtMs", "#pendingShard": "pendingShard", "#failureCount": "failureCount", "#lastFailure": "lastFailure", "#updated": "updatedAtMs", "#token": "executionToken", "#lease": "executionLeaseUntilMs", "#generation": "generation", "#checkpointRevision": "checkpointRevision" },
        ExpressionAttributeValues: { ":continuation": s("PENDING_CONTINUATION"), ":running": s("RUNNING"), ":nextRevision": s(nextRevision), ":due": n(due), ":shard": s(shardFor(claim.replayId)), ":failures": n(failures), ":failure": s(failure.slice(0, 1000)),
          ":generation": s(claim.generation), ":revision": s(claim.revision), ":checkpointRevision": s(claim.checkpointRevision), ":token": s(claim.token), ":lease": n(claim.leaseUntilMs), ":now": n(now) } }));
  }

  async listDueWinnerReplays(shard: string, limit: number, cursor?: Record<string, unknown>) {
    if (!/^\d{2}$/.test(shard) || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new RangeError("replay due query requires shard 00-15 and limit 1-1000");
    const response = await this.#client.send(new QueryCommand({ TableName: this.#jobs, IndexName: this.#index,
      KeyConditionExpression: "#shard = :shard AND #pendingDue <= :now", ExpressionAttributeNames: { "#shard": "pendingShard", "#pendingDue": "pendingDueAtMs" },
      ExpressionAttributeValues: { ":shard": s(shard), ":now": n(this.#clock()) }, Limit: limit, ExclusiveStartKey: cursor }));
    return { replayIds: ((response.Items ?? []) as Item[]).map(item => str(item, "replayId")).filter((id): id is string => !!id), cursor: response.LastEvaluatedKey };
  }

  async notifyDueWinnerReplay(replayId: string): Promise<boolean> {
    const response = await this.#get(replayId), item = response.Item as Item | undefined;
    const state = str(item, "state");
    if (!item || !["PENDING_CONTINUATION", "RUNNING", "QUEUED"].includes(state ?? "") || num(item, "pendingDueAtMs") > this.#clock() ||
        (str(item, "state") === "RUNNING" && num(item, "executionLeaseUntilMs") > this.#clock())) return false;
    const priorState = state!;
    const revision = canonicalDecimal(required(item, "revision"), "revision");
    const nextRevision = priorState === "PENDING_CONTINUATION" ? revision : (BigInt(revision) + 1n).toString();
    const eventId = `replay:${replayId}:${nextRevision}`, now = this.#clock();
    const nextNotifyAt = now + this.#queueRetry;
    if (!Number.isSafeInteger(nextNotifyAt)) throw new RangeError("replay queue retry time exceeds safe integer range");
    const envelope = { version: 1, eventId, kind: "RUN_WINNER_REPLAY", replayId };
    const running = priorState === "RUNNING";
    const updateNames: Record<string, string> = { "#state": "state", "#revision": "revision", "#updated": "updatedAtMs", "#due": "dueAtMs" };
    const updateValues: Record<string, any> = { ":revision": s(revision), ":now": n(now), ":nextNotifyAt": n(nextNotifyAt), ":shard": s(shardFor(replayId)) };
    let updateExpression: string, conditionExpression: string;
    if (running) {
      Object.assign(updateNames, { "#token": "executionToken", "#lease": "executionLeaseUntilMs", "#pendingDue": "pendingDueAtMs", "#pendingShard": "pendingShard", "#generation": "generation" });
      Object.assign(updateValues, { ":queued": s("QUEUED"), ":running": s("RUNNING"), ":nextRevision": s(nextRevision),
        ":generation": s(required(item, "generation")), ":token": s(required(item, "executionToken")) });
      updateExpression = "SET #state = :queued, #revision = :nextRevision, #updated = :now, #pendingDue = :nextNotifyAt, #pendingShard = :shard REMOVE #token, #lease";
      conditionExpression = "#state = :running AND #generation = :generation AND #revision = :revision AND #token = :token AND #lease <= :now AND #pendingDue <= :now";
    } else if (priorState === "PENDING_CONTINUATION") {
      Object.assign(updateNames, { "#pendingDue": "pendingDueAtMs", "#pendingShard": "pendingShard", "#readyAt": "readyAtMs" });
      Object.assign(updateValues, { ":queued": s("QUEUED"), ":continuation": s("PENDING_CONTINUATION") });
      updateExpression = "SET #state = :queued, #updated = :now, #pendingDue = :nextNotifyAt, #pendingShard = :shard REMOVE #readyAt";
      conditionExpression = "#state = :continuation AND #revision = :revision AND #due <= :now AND #pendingDue <= :now";
    } else {
      Object.assign(updateNames, { "#pendingDue": "pendingDueAtMs", "#pendingShard": "pendingShard" });
      Object.assign(updateValues, { ":queued": s("QUEUED"), ":nextRevision": s(nextRevision) });
      updateExpression = "SET #revision = :nextRevision, #updated = :now, #pendingDue = :nextNotifyAt";
      conditionExpression = "#state = :queued AND #revision = :revision AND #due <= :now AND #pendingDue <= :now";
    }
    try {
      await this.#client.send(new TransactWriteItemsCommand({ TransactItems: [
        { Update: { TableName: this.#jobs, Key: { replayId: s(replayId) }, UpdateExpression: updateExpression,
          ConditionExpression: conditionExpression,
          ExpressionAttributeNames: updateNames,
          ExpressionAttributeValues: updateValues } },
        { Put: { TableName: this.#outbox, Item: { outboxId: s(eventId), eventId: s(eventId), kind: s("RUN_WINNER_REPLAY"), payloadJson: s(JSON.stringify(envelope)),
          dispatchState: s("PENDING"), generation: s("0"), dueAtMs: n(now), failureCount: n(0), pendingShard: s(shardFor(eventId)), pendingDueAtMs: n(now), createdAtMs: n(now) },
          ConditionExpression: "attribute_not_exists(outboxId)" } },
      ] }));
      return true;
    } catch (error) {
      if (!isConditional(error)) {
        const after = (await this.#get(replayId)).Item as Item | undefined;
        if (after && str(after, "state") === "QUEUED" && BigInt(str(after, "revision") ?? "0") >= BigInt(nextRevision)) return true;
      }
      if (isConditional(error)) return false;
      throw error;
    }
  }

  async #get(replayId: string) { return this.#client.send(new GetItemCommand({ TableName: this.#jobs, Key: { replayId: s(replayId) }, ConsistentRead: true })); }
}
