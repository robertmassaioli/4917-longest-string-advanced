import { createHash, randomUUID } from "node:crypto";
import { DeleteItemCommand, GetItemCommand, PutItemCommand, QueryCommand, TransactWriteItemsCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { CANDIDATE_RANGE_SIZE, candidatePrefixRangeEnd, candidateSpaceSize, parseAssignedInterval, parseDecimalUint, UINT64_EXCLUSIVE_END, type AssignedInterval } from "../../shared/domain.ts";
import type { LeaseOutcome, LeaseRequest } from "../../coordinator/core/contracts.ts";
import type { GuestLeasePort } from "../../coordinator/core/guest-lease-port.ts";
import { isReadyIntervalEnvelope, type ReadyIntervalEnvelope } from "./dynamo-outbox.ts";

export interface DynamoRangeLeaseTables {
  campaigns: string;
  runs: string;
  allocationShards: string;
  readyIntervals: string;
  jobs: string;
  leaseRequests: string;
  outbox: string;
}
export interface DynamoRangeLeaseOptions {
  client: { send(command: unknown): Promise<any> };
  tables: DynamoRangeLeaseTables;
  clock?: () => number;
  idFactory?: () => string;
  allocationChunkCandidates?: string;
  shardCount?: number;
  maxShardProbes?: number;
  maxRefillAttempts?: number;
  maxContentionRetries?: number;
  recoverDueLeases?: (runId: string, ownerId: string) => Promise<number>;
}
export type ReadyHintState = "current" | "stale";

type Item = Record<string, { S?: string; N?: string; BOOL?: boolean }>;
const s = (S: string) => ({ S });
const n = (N: number) => ({ N: String(N) });
const attr = (item: Item | undefined, key: string) => item?.[key]?.S;
function scalar(item: Item, key: string): string | undefined { return item[key]?.S ?? item[key]?.N; }
function required(item: Item, key: string): string {
  const value = scalar(item, key);
  if (value === undefined) throw new Error(`stored item is missing ${key}`);
  return value;
}
function decimal(item: Item, key: string): bigint {
  const value = parseDecimalUint(attr(item, key), `stored ${key}`, UINT64_EXCLUSIVE_END);
  return value;
}
function numberAttr(item: Item, key: string): number {
  const value = item[key]?.N;
  if (!value || !/^(0|[1-9][0-9]*)$/.test(value)) throw new Error(`stored ${key} is missing or invalid`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new RangeError(`stored ${key} exceeds safe integer range`);
  return parsed;
}
function iso(ms: number): string {
  if (!Number.isSafeInteger(ms) || ms < 0) throw new RangeError("clock must return non-negative safe integer milliseconds");
  return new Date(ms).toISOString();
}
function hashTuple(value: unknown): string { return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex"); }
function shardName(campaignId: string, index: number): string { return `${campaignId}#${String(index).padStart(2, "0")}`; }
function readyKey(start: bigint): string { return start.toString().padStart(20, "0"); }
function dueShard(jobId: string): string { return String(createHash("sha256").update(jobId).digest()[0] % 16).padStart(2, "0"); }
function isConditional(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === "TransactionCanceledException" || name === "ConditionalCheckFailedException" || name === "TransactionConflictException";
}
function min(...values: bigint[]): bigint { return values.reduce((a, b) => a < b ? a : b); }

/** Demand-driven, sharded candidate inventory and fenced initial lease issuer. */
export class DynamoRangeLeaseStore implements GuestLeasePort {
  readonly #client: DynamoRangeLeaseOptions["client"];
  readonly #tables: DynamoRangeLeaseTables;
  readonly #clock: () => number;
  readonly #idFactory: () => string;
  readonly #chunk: bigint;
  readonly #shardCount: number;
  readonly #maxProbes: number;
  readonly #maxRefills: number;
  readonly #maxRetries: number;
  #recoverDue?: DynamoRangeLeaseOptions["recoverDueLeases"];
  constructor(options: DynamoRangeLeaseOptions) {
    for (const [name, table] of Object.entries(options.tables)) if (typeof table !== "string" || !table.trim()) throw new TypeError(`${name} table name is required`);
    if (new Set(Object.values(options.tables)).size !== Object.values(options.tables).length) throw new RangeError("range lease tables must be distinct");
    this.#client = options.client; this.#tables = options.tables; this.#clock = options.clock ?? Date.now; this.#idFactory = options.idFactory ?? randomUUID;
    const chunk = options.allocationChunkCandidates ?? "68719476736";
    this.#chunk = parseDecimalUint(chunk, "allocationChunkCandidates", UINT64_EXCLUSIVE_END);
    if (this.#chunk === 0n) throw new RangeError("allocationChunkCandidates must be positive");
    this.#shardCount = options.shardCount ?? 16;
    if (!Number.isSafeInteger(this.#shardCount) || this.#shardCount < 1 || this.#shardCount > 64) throw new RangeError("shardCount must be from 1 through 64");
    this.#maxProbes = options.maxShardProbes ?? this.#shardCount;
    this.#maxRefills = options.maxRefillAttempts ?? 2;
    this.#maxRetries = options.maxContentionRetries ?? 3;
    this.#recoverDue = options.recoverDueLeases;
    if (!Number.isSafeInteger(this.#maxProbes) || this.#maxProbes < 1 || this.#maxProbes > this.#shardCount ||
        !Number.isSafeInteger(this.#maxRefills) || this.#maxRefills < 0 || this.#maxRefills > 8 ||
        !Number.isSafeInteger(this.#maxRetries) || this.#maxRetries < 1 || this.#maxRetries > 8)
      throw new RangeError("probe, refill, and contention retry bounds are invalid");
  }

  /** Wire lifecycle recovery after constructing the mutually dependent AWS composition. */
  setDueLeaseRecovery(recover: NonNullable<DynamoRangeLeaseOptions["recoverDueLeases"]>): void {
    this.#recoverDue = recover;
  }

  async leaseOutcome(input: LeaseRequest, ownerId: string): Promise<LeaseOutcome> {
    const requestedRanges = input.requestedRanges ?? 1;
    if (!Number.isSafeInteger(requestedRanges) || requestedRanges < 1 || requestedRanges > 10)
      throw new RangeError("requestedRanges must be an integer between 1 and 10");
    const assignments: AssignedInterval[] = [];
    let terminal: LeaseOutcome = { status: "waiting" };
    for (let index = 0; index < requestedRanges; index++) {
      const outcome = await this.#leaseOneOutcome({ ...input, requestId: `${input.requestId}:${index}`, requestedRanges: 1 }, ownerId);
      if (outcome.status !== "leased") { terminal = outcome; break; }
      assignments.push(outcome.assignment);
    }
    if (assignments.length > 0) return { status: "leased", assignment: assignments[0], assignments };
    return terminal;
  }

  async #leaseOneOutcome(input: LeaseRequest, ownerId: string): Promise<LeaseOutcome> {
    const canonical = this.#validateRequest(input, ownerId);
    // Due-index rows are hints; recovery strongly rereads each job before returning it.
    await this.#recoverDue?.(canonical.runId, canonical.ownerId);
    const requestKey = `lease:${hashTuple([canonical.runId, canonical.requestId])}`;
    const signature = JSON.stringify([canonical.runId, canonical.requestId, canonical.ownerId, canonical.requestedCandidates,
      canonical.leaseDurationMs, canonical.maxOutstandingUnits ?? null, canonical.maxOutstandingCandidates ?? null]);
    const requestHash = hashTuple(signature);
    const now = this.#clock();
    const requestedExpiryMs = now + canonical.leaseDurationMs;
    iso(requestedExpiryMs);

    let refillAttempts = 0;
    for (let retry = 0; retry < this.#maxRetries; retry++) {
      const run = await this.#get(this.#tables.runs, { runId: s(canonical.runId) });
      if (!run) throw new RangeError("run does not exist");
      const state = required(run, "state");
      if (attr(run, "ownerId") !== canonical.ownerId) throw new RangeError("run belongs to another guest");
      if (state === "PAUSED") return { status: "paused" };
      if (state === "STOPPED") return { status: "stopped" };
      if (state === "EXPIRED") return { status: "expired" };
      if (state === "COMPLETED") return { status: "exhausted" };
      if (state !== "CREATED" && state !== "ACTIVE") throw new Error("stored run state is invalid for leasing");
      const campaignLength = numberAttr(run, "campaignLength");
      if (campaignLength === 16) {
        if (BigInt(canonical.requestedCandidates) !== CANDIDATE_RANGE_SIZE)
          throw new RangeError("length-16 clients must request the full nine-nibble candidate range");
        if (this.#chunk < CANDIDATE_RANGE_SIZE || (1n << 28n) % BigInt(this.#shardCount) !== 0n)
          throw new RangeError("length-16 AWS allocation requires full-range chunks and prefix-aligned shard boundaries");
      }
      const runExpiry = run.expiresAtMs?.N === undefined ? undefined : numberAttr(run, "expiresAtMs");
      if (runExpiry !== undefined && runExpiry <= now) return { status: "expired" };
      const existingRequest = await this.#get(this.#tables.leaseRequests, { requestKey: s(requestKey) });
      if (existingRequest) return this.#existingRequest(existingRequest, canonical, requestHash, now);
      const campaignId = required(run, "campaignId"), length = numberAttr(run, "campaignLength");
      const capacity = candidateSpaceSize(length);
      const allowance = parseDecimalUint(attr(run, "candidateAllowance"), "candidateAllowance", capacity);
      const allocated = decimal(run, "allocatedCandidates");
      const outstandingUnits = parseDecimalUint(attr(run, "outstandingUnits") ?? "0", "outstandingUnits", UINT64_EXCLUSIVE_END);
      const outstandingCandidates = parseDecimalUint(attr(run, "outstandingCandidates") ?? "0", "outstandingCandidates", UINT64_EXCLUSIVE_END);
      if (allocated >= allowance) return outstandingUnits > 0n ? { status: "waiting" } : { status: "exhausted" };
      if (canonical.maxOutstandingUnits !== undefined && outstandingUnits >= BigInt(canonical.maxOutstandingUnits))
        return { status: "waiting", reason: "reservation-limit" };
      const reservationCapacity = canonical.maxOutstandingCandidates === undefined ? UINT64_EXCLUSIVE_END
        : BigInt(canonical.maxOutstandingCandidates) - outstandingCandidates;
      if (reservationCapacity <= 0n) return { status: "waiting", reason: "reservation-limit" };

      const ready = await this.#findReady(run, canonical.requestId);
      if (ready) {
        const input: CanonicalLeaseRequest = { ...canonical, campaignId, length,
          semanticsRevision: required(run, "semanticsRevision"), buildId: required(run, "buildId"), shardIndex: numberAttr(ready, "shardIndex") };
        const runExpiry = run.expiresAtMs?.N === undefined ? undefined : numberAttr(run, "expiresAtMs");
        const expiresAtMs = runExpiry === undefined ? requestedExpiryMs : Math.min(requestedExpiryMs, runExpiry);
        const outcome = await this.#leaseFromReady({ input, requestKey, requestHash, requestSignature: signature,
          run, ready, now, expiresAtMs, allowance, allocated, outstandingUnits, outstandingCandidates, reservationCapacity });
        if (outcome) return outcome;
        const afterRace = await this.#get(this.#tables.leaseRequests, { requestKey: s(requestKey) });
        if (afterRace) continue;
        continue;
      }

      if (refillAttempts >= this.#maxRefills) break;
      let allocatedShard = false, allocationContention = false;
      const base = Number.parseInt(hashTuple([campaignId, canonical.requestId]).slice(0, 8), 16) % this.#shardCount;
      for (let probe = 0; probe < this.#maxProbes; probe++) {
        const index = (base + probe) % this.#shardCount;
        const shard = await this.#ensureShard(run, campaignId, length, index);
        if (!shard) continue;
        if (await this.#allocateChunk(shard, run, now)) { allocatedShard = true; break; }
        allocationContention = true;
      }
      if (!allocatedShard) {
        if (allocationContention) continue;
        return { status: "waiting" };
      }
      refillAttempts++;
      // Cursor advancement and READY/outbox publication already committed atomically.
      // A following bounded pass consumes that durable inventory for this request.
    }
    const run = await this.#get(this.#tables.runs, { runId: s(canonical.runId) });
    if (!run) throw new RangeError("run does not exist");
    const state = required(run, "state");
    if (attr(run, "ownerId") !== canonical.ownerId) throw new RangeError("run belongs to another guest");
    if (state === "PAUSED") return { status: "paused" };
    if (state === "STOPPED") return { status: "stopped" };
    if (state === "EXPIRED") return { status: "expired" };
    if (state === "COMPLETED") return { status: "exhausted" };
    const expiry = run.expiresAtMs?.N === undefined ? undefined : numberAttr(run, "expiresAtMs");
    if (expiry !== undefined && expiry <= this.#clock()) return { status: "expired" };
    const after = await this.#get(this.#tables.leaseRequests, { requestKey: s(requestKey) });
    if (after) return this.#existingRequest(after, canonical, requestHash, this.#clock());
    return { status: "waiting" };
  }

  /** Strongly read the durable READY row; absent or revision-mismatched hints are stale. */
  async readyHintState(envelopeValue: unknown): Promise<ReadyHintState> {
    if (!isReadyIntervalEnvelope(envelopeValue)) throw new TypeError("invalid READY_INTERVAL envelope");
    const envelope = envelopeValue;
    const item = await this.#get(this.#tables.readyIntervals, { campaignShard: s(envelope.campaignShard), readyKey: s(envelope.readyKey) });
    return item && attr(item, "readyId") === envelope.readyId && attr(item, "revision") === envelope.revision ? "current" : "stale";
  }

  async #leaseFromReady(options: { input: CanonicalLeaseRequest; requestKey: string; requestHash: string; requestSignature: string;
    run: Item; ready: Item; now: number; expiresAtMs: number; allowance: bigint; allocated: bigint; outstandingUnits: bigint;
    outstandingCandidates: bigint; reservationCapacity: bigint }): Promise<LeaseOutcome | null> {
    const { input, ready, run, now, expiresAtMs } = options;
    const fixedRangeSize = input.length === 16 ? CANDIDATE_RANGE_SIZE : undefined;
    if (fixedRangeSize !== undefined && BigInt(input.requestedCandidates) !== fixedRangeSize)
      throw new RangeError("length-16 clients must request the full nine-nibble candidate range");
    const start = parseDecimalUint(attr(ready, "startId"), "ready.startId", UINT64_EXCLUSIVE_END);
    const end = parseDecimalUint(attr(ready, "endId"), "ready.endId", UINT64_EXCLUSIVE_END);
    if (start >= end) throw new Error("READY interval must be non-empty and ordered");
    const revision = required(ready, "revision");
    const prefixRangeRemaining = candidatePrefixRangeEnd(input.length, start) - start;
    if (fixedRangeSize !== undefined && (start % fixedRangeSize !== 0n || end - start < fixedRangeSize ||
        options.allowance - options.allocated < fixedRangeSize || options.reservationCapacity < fixedRangeSize)) return null;
    const amount = min(BigInt(input.requestedCandidates), options.allowance - options.allocated, end - start,
      options.reservationCapacity, prefixRangeRemaining);
    if (fixedRangeSize !== undefined && amount !== fixedRangeSize) return null;
    if (amount <= 0n) return null;
    const leaseEnd = start + amount;
    const jobId = this.#idFactory(), leaseToken = this.#idFactory();
    if (!jobId || !leaseToken) throw new Error("job and lease token factories must return non-empty IDs");
    const rawGeneration = scalar(ready, "leaseGeneration");
    const generation = rawGeneration === undefined ? "1" :
      parseDecimalUint(rawGeneration, "ready.leaseGeneration", UINT64_EXCLUSIVE_END).toString();
    const assignment: AssignedInterval = parseAssignedInterval({ protocolVersion: 1, kind: "assigned-interval", jobId,
      campaignId: input.campaignId, runId: input.runId, length: input.length,
      interval: { startId: start.toString(), endId: leaseEnd.toString() },
      lease: { generation, token: leaseToken, expiresAt: iso(expiresAtMs) },
      evaluator: { semanticsRevision: input.semanticsRevision, buildId: input.buildId } });
    const nextRunRevision = (BigInt(required(run, "revision")) + 1n).toString();
    const newAllocated = options.allocated + amount;
    const newOutstandingUnits = options.outstandingUnits + 1n;
    const newOutstandingCandidates = options.outstandingCandidates + amount;
    const generationCondition = rawGeneration === undefined ? "attribute_not_exists(#leaseGeneration)" : "#leaseGeneration = :leaseGeneration";
    const items: any[] = [{ Delete: { TableName: this.#tables.readyIntervals,
      Key: { campaignShard: s(required(ready, "campaignShard")), readyKey: s(required(ready, "readyKey")) },
      ConditionExpression: `#state = :ready AND #revision = :revision AND #start = :start AND #end = :end AND #campaignId = :campaignId AND #length = :length AND #semantics = :semantics AND #buildId = :buildId AND ${generationCondition}`,
      ExpressionAttributeNames: { "#state": "state", "#revision": "revision", "#start": "startId", "#end": "endId", "#campaignId": "campaignId", "#length": "length", "#semantics": "semanticsRevision", "#buildId": "buildId", "#leaseGeneration": "leaseGeneration" },
      ExpressionAttributeValues: { ":ready": s("READY"), ":revision": s(revision), ":start": s(start.toString()), ":end": s(end.toString()),
        ":campaignId": s(input.campaignId), ":length": n(input.length), ":semantics": s(input.semanticsRevision), ":buildId": s(input.buildId),
        ...(rawGeneration === undefined ? {} : { ":leaseGeneration": s(generation) }) } } },
    { Put: { TableName: this.#tables.jobs, Item: { jobId: s(jobId), runId: s(input.runId), ownerId: s(input.ownerId), campaignId: s(input.campaignId),
      length: s(String(input.length)), shardIndex: n(input.shardIndex), startId: s(start.toString()), endId: s(leaseEnd.toString()), state: s("LEASED"), generation: s(generation),
      leaseToken: s(leaseToken), leaseExpiresAtMs: n(expiresAtMs), semanticsRevision: s(input.semanticsRevision), buildId: s(input.buildId), revision: s("0"),
      statusRunId: s(input.runId), statusJobSortKey: s(jobId), leaseDueShard: s(dueShard(jobId)), leaseDueAtMs: n(expiresAtMs), leaseRequestKey: s(options.requestKey) },
      ConditionExpression: "attribute_not_exists(jobId)" } },
    { Put: { TableName: this.#tables.leaseRequests, Item: { requestKey: s(options.requestKey), runId: s(input.runId), requestId: s(input.requestId),
      ownerId: s(input.ownerId), requestHash: s(options.requestHash), requestSignature: s(options.requestSignature), jobId: s(jobId), generation: s(generation),
      assignmentJson: s(JSON.stringify(assignment)), expiresAtMs: n(expiresAtMs), createdAtMs: n(now) }, ConditionExpression: "attribute_not_exists(requestKey)" } },
    { Update: { TableName: this.#tables.runs, Key: { runId: s(input.runId) },
      UpdateExpression: "SET #allocated = :nextAllocated, #state = :active, #revision = :nextRevision, #outstandingUnits = :nextUnits, #outstandingCandidates = :nextOutstanding",
      ConditionExpression: "#ownerId = :ownerId AND (#state = :created OR #state = :active) AND (attribute_not_exists(#expiresAt) OR #expiresAt > :now) AND #revision = :revision AND #allocated = :allocated AND #allowance = :allowance AND #outstandingUnits = :units AND #outstandingCandidates = :outstanding",
      ExpressionAttributeNames: { "#ownerId": "ownerId", "#state": "state", "#expiresAt": "expiresAtMs", "#revision": "revision", "#allocated": "allocatedCandidates",
        "#allowance": "candidateAllowance", "#outstandingUnits": "outstandingUnits", "#outstandingCandidates": "outstandingCandidates" },
      ExpressionAttributeValues: { ":ownerId": s(input.ownerId), ":created": s("CREATED"), ":active": s("ACTIVE"), ":now": n(now),
        ":revision": s(required(run, "revision")), ":nextRevision": s(nextRunRevision), ":allocated": s(options.allocated.toString()),
        ":nextAllocated": s(newAllocated.toString()), ":allowance": s(options.allowance.toString()), ":units": s(options.outstandingUnits.toString()),
        ":nextUnits": s(newOutstandingUnits.toString()), ":outstanding": s(options.outstandingCandidates.toString()), ":nextOutstanding": s(newOutstandingCandidates.toString()) } } }];
    if (leaseEnd < end) {
      const remainderRevision = "0";
      const readyId = required(ready, "campaignShard") + ":" + leaseEnd.toString();
      const remainder = { version: 1 as const, eventId: `ready:${readyId}:${remainderRevision}`, kind: "READY_INTERVAL" as const,
        readyId, revision: remainderRevision, campaignShard: required(ready, "campaignShard"), readyKey: readyKey(leaseEnd) };
      items.push({ Put: { TableName: this.#tables.readyIntervals, Item: { campaignShard: s(remainder.campaignShard), readyKey: s(remainder.readyKey), readyId: s(readyId),
        campaignId: s(input.campaignId), shardIndex: n(input.shardIndex), length: n(input.length), semanticsRevision: s(input.semanticsRevision), buildId: s(input.buildId),
        startId: s(leaseEnd.toString()), endId: s(end.toString()), state: s("READY"),
        revision: s(remainderRevision), createdAtMs: n(now) }, ConditionExpression: "attribute_not_exists(campaignShard) AND attribute_not_exists(readyKey)" } });
      items.push({ Put: { TableName: this.#tables.outbox, Item: this.#outboxItem(remainder, now), ConditionExpression: "attribute_not_exists(outboxId)" } });
    }
    try { await this.#client.send(new TransactWriteItemsCommand({ TransactItems: items })); return { status: "leased", assignment }; }
    catch (error) {
      const existing = await this.#get(this.#tables.leaseRequests, { requestKey: s(options.requestKey) });
      if (existing) return null;
      if (isConditional(error)) return null;
      throw error;
    }
  }

  async #findReady(run: Item, requestId: string): Promise<Item | undefined> {
    const campaignId = required(run, "campaignId"), length = numberAttr(run, "campaignLength");
    const start = Number.parseInt(hashTuple([campaignId, requestId, "ready"]).slice(0, 8), 16) % this.#shardCount;
    for (let probe = 0; probe < this.#maxProbes; probe++) {
      const index = (start + probe) % this.#shardCount;
      const partition = shardName(campaignId, index);
      const response = await this.#client.send(new QueryCommand({ TableName: this.#tables.readyIntervals, ConsistentRead: true,
        KeyConditionExpression: "#campaignShard = :campaignShard", ExpressionAttributeNames: { "#campaignShard": "campaignShard" },
        ExpressionAttributeValues: { ":campaignShard": s(partition) }, Limit: 1, ScanIndexForward: true }));
      const item = (response.Items as Item[] | undefined)?.[0];
      if (item) {
        if (attr(item, "campaignId") !== campaignId || scalar(item, "length") !== String(length) ||
            attr(item, "semanticsRevision") !== required(run, "semanticsRevision") || attr(item, "buildId") !== required(run, "buildId") ||
            numberAttr(item, "shardIndex") !== index || attr(item, "state") !== "READY")
          throw new Error("READY interval belongs to a different campaign identity");
        return item;
      }
    }
    return undefined;
  }

  async #ensureShard(run: Item, campaignId: string, length: number, index: number): Promise<Item | undefined> {
    const capacity = candidateSpaceSize(length), start = capacity * BigInt(index) / BigInt(this.#shardCount);
    const end = capacity * BigInt(index + 1) / BigInt(this.#shardCount);
    if (start >= end) return undefined;
    const shardId = shardName(campaignId, index);
    const existing = await this.#get(this.#tables.allocationShards, { shardId: s(shardId) });
    if (existing) return this.#assertShardBinding(existing, run, campaignId, index, start, end);
    const item: Item = { shardId: s(shardId), campaignId: s(campaignId), shardIndex: n(index), length: s(String(length)), startId: s(start.toString()),
      endId: s(end.toString()), nextId: s(start.toString()), revision: s("0"), semanticsRevision: s(required(run, "semanticsRevision")),
      buildId: s(required(run, "buildId")) };
    try {
      await this.#client.send(new PutItemCommand({ TableName: this.#tables.allocationShards, Item: item, ConditionExpression: "attribute_not_exists(shardId)" }));
      return item;
    } catch (error) {
      if (!isConditional(error)) throw error;
      const winner = await this.#get(this.#tables.allocationShards, { shardId: s(shardId) });
      return winner ? this.#assertShardBinding(winner, run, campaignId, index, start, end) : undefined;
    }
  }

  #assertShardBinding(item: Item, run: Item, campaignId: string, index: number, start: bigint, end: bigint): Item {
    if (attr(item, "campaignId") !== campaignId || scalar(item, "shardIndex") !== String(index) || scalar(item, "length") !== required(run, "campaignLength") ||
        attr(item, "startId") !== start.toString() || attr(item, "endId") !== end.toString() ||
        attr(item, "semanticsRevision") !== required(run, "semanticsRevision") || attr(item, "buildId") !== required(run, "buildId"))
      throw new Error("allocation shard binding does not match the immutable run campaign");
    return item;
  }

  async #allocateChunk(shard: Item, run: Item, now: number): Promise<boolean> {
    const shardId = required(shard, "shardId"), start = decimal(shard, "nextId"), end = decimal(shard, "endId");
    if (start >= end) return false;
    const chunkEnd = start + this.#chunk < end ? start + this.#chunk : end;
    const rangeEnd = candidatePrefixRangeEnd(numberAttr(run, "campaignLength"), start);
    const next = rangeEnd < chunkEnd ? rangeEnd : chunkEnd;
    if (numberAttr(run, "campaignLength") === 16) {
      if (this.#chunk < CANDIDATE_RANGE_SIZE) throw new RangeError("allocationChunkCandidates must fit a complete nine-nibble candidate range");
      if (start % CANDIDATE_RANGE_SIZE !== 0n || next - start !== CANDIDATE_RANGE_SIZE) return false;
    }
    const revision = required(shard, "revision"), nextRevision = (BigInt(revision) + 1n).toString();
    const readyId = `${shardId}:${start.toString()}`, key = readyKey(start);
    const event: ReadyIntervalEnvelope & { campaignShard: string; readyKey: string } = {
      version: 1, eventId: `ready:${readyId}:0`, kind: "READY_INTERVAL", readyId, revision: "0", campaignShard: shardId, readyKey: key,
    };
    const ready = { campaignShard: s(shardId), readyKey: s(key), readyId: s(readyId), campaignId: s(required(run, "campaignId")),
      shardIndex: n(Number(required(shard, "shardIndex"))), length: n(numberAttr(run, "campaignLength")), semanticsRevision: s(required(run, "semanticsRevision")),
      buildId: s(required(run, "buildId")), startId: s(start.toString()), endId: s(next.toString()), state: s("READY"), revision: s("0"), createdAtMs: n(now) };
    const [campaign] = await Promise.all([this.#get(this.#tables.campaigns, { campaignId: s(required(run, "campaignId")) })]);
    if (!campaign || attr(campaign, "semanticsRevision") !== required(run, "semanticsRevision") || attr(campaign, "buildId") !== required(run, "buildId") ||
        scalar(campaign, "length") !== required(run, "campaignLength")) throw new RangeError("campaign config changed after run creation");
    try {
      await this.#client.send(new TransactWriteItemsCommand({ TransactItems: [
        { Update: { TableName: this.#tables.allocationShards, Key: { shardId: s(shardId) },
          UpdateExpression: "SET #next = :next, #revision = :nextRevision",
          ConditionExpression: "#next = :oldNext AND #end = :end AND #start = :start AND #revision = :revision AND #campaignId = :campaignId AND #index = :index AND #length = :length AND #semantics = :semantics AND #buildId = :buildId",
          ExpressionAttributeNames: { "#next": "nextId", "#end": "endId", "#start": "startId", "#revision": "revision", "#campaignId": "campaignId", "#index": "shardIndex", "#length": "length", "#semantics": "semanticsRevision", "#buildId": "buildId" },
          ExpressionAttributeValues: { ":next": s(next.toString()), ":oldNext": s(start.toString()), ":end": s(end.toString()), ":revision": s(revision),
            ":start": s(required(shard, "startId")), ":nextRevision": s(nextRevision), ":campaignId": s(required(run, "campaignId")), ":index": n(numberAttr(shard, "shardIndex")),
            ":length": s(String(numberAttr(run, "campaignLength"))), ":semantics": s(required(run, "semanticsRevision")), ":buildId": s(required(run, "buildId")) } } },
        { ConditionCheck: { TableName: this.#tables.campaigns, Key: { campaignId: s(required(run, "campaignId")) },
          ConditionExpression: "#length = :length AND #semantics = :semantics AND #buildId = :buildId",
          ExpressionAttributeNames: { "#length": "length", "#semantics": "semanticsRevision", "#buildId": "buildId" },
          ExpressionAttributeValues: { ":length": n(Number(required(run, "campaignLength"))), ":semantics": s(required(run, "semanticsRevision")), ":buildId": s(required(run, "buildId")) } } },
        { Put: { TableName: this.#tables.readyIntervals, Item: ready, ConditionExpression: "attribute_not_exists(campaignShard) AND attribute_not_exists(readyKey)" } },
        { Put: { TableName: this.#tables.outbox, Item: this.#outboxItem(event, now), ConditionExpression: "attribute_not_exists(outboxId)" } },
      ] }));
      return true;
    } catch (error) {
      if (isConditional(error)) return false;
      const readyAfter = await this.#get(this.#tables.readyIntervals, { campaignShard: s(shardId), readyKey: s(key) });
      if (readyAfter && attr(readyAfter, "startId") === start.toString() && attr(readyAfter, "endId") === next.toString()) return true;
      throw error;
    }
  }

  async #get(table: string, key: Record<string, { S: string }>): Promise<Item | undefined> {
    const response = await this.#client.send(new GetItemCommand({ TableName: table, Key: key, ConsistentRead: true }));
    return response.Item as Item | undefined;
  }

  #validateRequest(input: LeaseRequest, ownerId: string): CanonicalLeaseRequest {
    if (!input || typeof input !== "object") throw new TypeError("lease request must be an object");
    if (typeof input.runId !== "string" || input.runId.length === 0 || typeof input.requestId !== "string" || input.requestId.length === 0)
      throw new TypeError("runId and requestId must be non-empty strings");
    if (typeof ownerId !== "string" || ownerId.length === 0) throw new TypeError("ownerId must be a non-empty string");
    const requestedCandidates = parseDecimalUint(input.requestedCandidates, "requestedCandidates", UINT64_EXCLUSIVE_END);
    if (requestedCandidates === 0n) throw new RangeError("requestedCandidates must be positive");
    if (!Number.isSafeInteger(input.leaseDurationMs) || input.leaseDurationMs <= 0) throw new RangeError("leaseDurationMs must be a positive safe integer");
    if (input.maxOutstandingUnits !== undefined && (!Number.isSafeInteger(input.maxOutstandingUnits) || input.maxOutstandingUnits < 1))
      throw new RangeError("maxOutstandingUnits must be a positive safe integer");
    const maxOutstandingCandidates = input.maxOutstandingCandidates === undefined ? undefined
      : parseDecimalUint(input.maxOutstandingCandidates, "maxOutstandingCandidates", UINT64_EXCLUSIVE_END);
    if (maxOutstandingCandidates === 0n) throw new RangeError("maxOutstandingCandidates must be positive");
    return { runId: input.runId, requestId: input.requestId, ownerId, requestedCandidates: requestedCandidates.toString(),
      leaseDurationMs: input.leaseDurationMs, maxOutstandingUnits: input.maxOutstandingUnits,
      maxOutstandingCandidates: maxOutstandingCandidates?.toString() };
  }

  #existingRequest(item: Item, expected: CanonicalLeaseRequest, requestHash: string, now: number): LeaseOutcome {
    if (attr(item, "runId") !== expected.runId || attr(item, "requestId") !== expected.requestId || attr(item, "ownerId") !== expected.ownerId)
      throw new RangeError("requestId already exists with conflicting lease identity");
    if (attr(item, "requestHash") !== requestHash) throw new RangeError("requestId already exists with conflicting lease request fields");
    if (numberAttr(item, "expiresAtMs") <= now) return { status: "waiting" };
    const assignment = parseAssignedInterval(JSON.parse(required(item, "assignmentJson")));
    return { status: "leased", assignment };
  }

  #outboxItem(event: ReadyIntervalEnvelope & { campaignShard: string; readyKey: string }, now: number): Item {
    const shard = String(createHash("sha256").update(event.eventId).digest()[0] % 16).padStart(2, "0");
    return { outboxId: s(event.eventId), eventId: s(event.eventId), kind: s(event.kind), payloadJson: s(JSON.stringify(event)), createdAtMs: n(now),
      dispatchState: s("PENDING"), generation: s("0"), dueAtMs: n(now), failureCount: n(0), pendingShard: s(shard), pendingDueAtMs: n(now) };
  }
}

interface CanonicalLeaseRequest {
  runId: string; requestId: string; ownerId: string; requestedCandidates: string; leaseDurationMs: number;
  maxOutstandingUnits?: number; maxOutstandingCandidates?: string; campaignId?: string; length?: number; semanticsRevision?: string; buildId?: string; shardIndex?: number;
}
