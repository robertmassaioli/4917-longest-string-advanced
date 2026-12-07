import { createHash } from "node:crypto";
import { GetItemCommand, QueryCommand, TransactWriteItemsCommand } from "@aws-sdk/client-dynamodb";
import { parseAssignedInterval, parseDecimalUint, UINT64_EXCLUSIVE_END, type AssignedInterval } from "../../shared/domain.ts";
import type { LeaseRenewalOutcome, LeaseRenewalRequest, Run, RunStatus, RunStatusOptions } from "../../coordinator/core/contracts.ts";
import type { GuestRunPort } from "../../coordinator/core/guest-run-port.ts";
import type { GuestRunLifecyclePort, RunLifecyclePage } from "../../coordinator/core/guest-run-lifecycle-port.ts";

type Attr = { S?: string; N?: string };
type Item = Record<string, Attr>;
const s = (S: string): Attr => ({ S });
const n = (N: number): Attr => ({ N: String(N) });
const str = (item: Item | undefined, key: string): string | undefined => item?.[key]?.S;
const get = (item: Item, key: string): string => {
  const value = item[key]?.S ?? item[key]?.N;
  if (value === undefined) throw new Error(`stored item is missing ${key}`);
  return value;
};
const num = (item: Item, key: string): number => {
  const raw = item[key]?.N ?? item[key]?.S;
  if (!raw || !/^(0|[1-9][0-9]*)$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error(`stored ${key} is invalid`);
  return Number(raw);
};
const isConflict = (error: unknown) => ["TransactionCanceledException", "ConditionalCheckFailedException", "TransactionConflictException"]
  .includes(String((error as { name?: unknown } | null)?.name ?? ""));
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
const dueShard = (jobId: string) => String(createHash("sha256").update(jobId).digest()[0] % 16).padStart(2, "0");
const iso = (ms: number) => {
  if (!Number.isSafeInteger(ms) || ms < 0) throw new RangeError("clock must return non-negative safe integer milliseconds");
  return new Date(ms).toISOString();
};
const pageLimit = (limit?: number) => {
  if (limit === undefined) return 100;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("page limit must be a positive safe integer");
  return Math.min(limit, 100);
};
function cursorEncode(runId: string, sortKey: string): string {
  return Buffer.from(JSON.stringify({ v: 1, runId, sortKey }), "utf8").toString("base64url");
}
function cursorDecode(runId: string, cursor?: string): string | undefined {
  if (cursor === undefined) return undefined;
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<string, unknown>;
    if (value.v !== 1 || value.runId !== runId || typeof value.sortKey !== "string" || !value.sortKey) throw new Error();
    return value.sortKey;
  } catch { throw new RangeError("run status cursor is invalid or belongs to another run"); }
}

export interface DynamoRunLifecycleTables {
  runs: string; jobs: string; leaseRequests: string; leaseRenewals: string; returnedJobs: string;
  readyIntervals: string; outbox: string;
}
export interface DynamoRunLifecycleOptions {
  client: { send(command: unknown): Promise<any> };
  tables: DynamoRunLifecycleTables;
  runPort: Pick<GuestRunPort, "getRun">;
  jobsByRunIndex: string;
  jobsByLeaseDueIndex: string;
  clock?: () => number;
  maxReturnPage?: number;
}

/** Lifecycle transitions, renewal, status and bounded lease recovery over durable job/run rows. */
export class DynamoRunLifecycleStore implements GuestRunLifecyclePort {
  readonly #client: DynamoRunLifecycleOptions["client"];
  readonly #tables: DynamoRunLifecycleTables;
  readonly #runPort: DynamoRunLifecycleOptions["runPort"];
  readonly #runIndex: string;
  readonly #dueIndex: string;
  readonly #clock: () => number;
  readonly #maxReturnPage: number;
  constructor(options: DynamoRunLifecycleOptions) {
    this.#client = options.client; this.#tables = options.tables; this.#runPort = options.runPort;
    this.#runIndex = options.jobsByRunIndex; this.#dueIndex = options.jobsByLeaseDueIndex; this.#clock = options.clock ?? Date.now;
    this.#maxReturnPage = options.maxReturnPage ?? 128;
    if (!this.#runIndex || !this.#dueIndex || !Number.isSafeInteger(this.#maxReturnPage) || this.#maxReturnPage < 1 || this.#maxReturnPage > 100)
      throw new RangeError("lifecycle indexes and a return page size from 1 through 100 are required");
    if (new Set(Object.values(this.#tables)).size !== Object.values(this.#tables).length) throw new RangeError("lifecycle tables must be distinct");
  }

  async runStatus(runId: string, ownerId: string, options: RunStatusOptions = {}): Promise<RunStatus> {
    let run = await this.#ownedRun(runId, ownerId);
    if (run.expiresAtMs?.N !== undefined && num(run, "expiresAtMs") <= this.#clock() &&
        ["CREATED", "ACTIVE", "PAUSED"].includes(get(run, "state"))) {
      await this.#setRunState(runId, ownerId, ["CREATED", "ACTIVE", "PAUSED"], "EXPIRED");
      run = await this.#ownedRun(runId, ownerId);
    }
    if (["STOPPED", "EXPIRED", "COMPLETED"].includes(get(run, "state")))
      await this.returnRunPage(runId, ownerId, this.#maxReturnPage, undefined, get(run, "state") === "STOPPED" ? "stopped" : "run-expired");
    await this.recoverDueLeases(32, runId, ownerId);
    const limit = pageLimit(options.limit), after = cursorDecode(runId, options.cursor);
    const result = await this.#client.send(new QueryCommand({ TableName: this.#tables.jobs, IndexName: this.#runIndex,
      KeyConditionExpression: after ? "#run = :run AND #sort > :after" : "#run = :run",
      ExpressionAttributeNames: { "#run": "statusRunId", ...(after ? { "#sort": "statusJobSortKey" } : {}) },
      ExpressionAttributeValues: { ":run": s(runId), ...(after ? { ":after": s(after) } : {}) }, ScanIndexForward: true, Limit: limit + 1 }));
    const hints = (result.Items ?? []) as Item[];
    const leases = [] as RunStatus["outstandingLeases"];
    let lastSortKey: string | undefined;
    for (const hint of hints.slice(0, limit)) {
      const jobId = get(hint, "jobId"), fresh = await this.#get(this.#tables.jobs, { jobId: s(jobId) });
      lastSortKey = get(hint, "statusJobSortKey");
      if (!fresh || str(fresh, "runId") !== runId || str(fresh, "state") !== "LEASED") continue;
      leases.push({ jobId, interval: { startId: get(fresh, "startId"), endId: get(fresh, "endId") },
        generation: get(fresh, "generation"), expiresAt: iso(num(fresh, "leaseExpiresAtMs")) });
    }
    const hasMore = hints.length > limit;
    const updated = await this.#get(this.#tables.runs, { runId: s(runId) });
    if (!updated || str(updated, "ownerId") !== ownerId) throw new RangeError("run does not exist");
    return { outstandingLeases: leases, nextCursor: hasMore && lastSortKey ? cursorEncode(runId, lastSortKey) : null,
      outstandingCandidates: get(updated, "outstandingCandidates"), outstandingUnits: Number(get(updated, "outstandingUnits")),
      submittedCandidates: get(updated, "submittedCandidates") };
  }

  async pauseRun(runId: string, ownerId: string): Promise<Run> {
    await this.#setRunState(runId, ownerId, ["CREATED", "ACTIVE"], "PAUSED");
    return (await this.#runPort.getRun(runId))!;
  }
  async resumeRun(runId: string, ownerId: string): Promise<RunLifecyclePage> {
    await this.#setRunState(runId, ownerId, ["PAUSED"], "ACTIVE");
    const current = await this.#ownedRun(runId, ownerId);
    if (get(current, "state") === "EXPIRED") {
      const page = await this.returnRunPage(runId, ownerId, this.#maxReturnPage, undefined, "run-expired");
      return page;
    }
    const returnedCount = await this.recoverDueLeases(this.#maxReturnPage, runId, ownerId);
    return { run: (await this.#runPort.getRun(runId))!, returnedCount, nextCursor: null };
  }
  async stopRun(runId: string, ownerId: string, limit = this.#maxReturnPage, cursor?: string): Promise<RunLifecyclePage> {
    await this.#setRunState(runId, ownerId, ["CREATED", "ACTIVE", "PAUSED"], "STOPPED");
    const current = await this.#ownedRun(runId, ownerId);
    return this.returnRunPage(runId, ownerId, limit, cursor, get(current, "state") === "STOPPED" ? "stopped" : "run-expired");
  }

  async renewLease(input: LeaseRenewalRequest, ownerId: string): Promise<LeaseRenewalOutcome> {
    if (typeof input.runId !== "string" || !input.runId || typeof input.requestId !== "string" || !input.requestId)
      throw new TypeError("runId and requestId are required");
    if (!Number.isSafeInteger(input.leaseDurationMs) || input.leaseDurationMs <= 0) throw new RangeError("leaseDurationMs must be positive");
    const key = `renew:${hash([input.runId, input.requestId])}`;
    const assignment = parseAssignedInterval(input.assignment);
    if (assignment.runId !== input.runId) throw new RangeError("renewal assignment does not match the run");
    const signature = hash([input.runId, input.requestId, input.assignment, input.leaseDurationMs]);
    const canonicalSignature = hash([input.runId, input.requestId, assignment, input.leaseDurationMs]);
    const run = await this.#get(this.#tables.runs, { runId: s(input.runId) });
    if (!run || str(run, "ownerId") !== ownerId) throw new RangeError("run does not exist");

    // A persisted request outcome is immutable. Authenticate ownership and validate the
    // canonical request first, then replay before current state/expiry/job gates.
    const prior = await this.#get(this.#tables.leaseRenewals, { renewalKey: s(key) });
    if (prior) {
      const storedCanonical = str(prior, "canonicalSignature");
      if (storedCanonical !== undefined
        ? storedCanonical !== canonicalSignature || get(prior, "leaseDurationMs") !== String(input.leaseDurationMs)
        : str(prior, "signature") !== signature)
        throw new RangeError("renewal request ID conflicts with another request");
      return JSON.parse(get(prior, "outcomeJson")) as LeaseRenewalOutcome;
    }

    const now = this.#clock();
    const state = get(run, "state");
    if (state === "PAUSED") return { status: "paused" };
    if (state === "STOPPED") return { status: "stopped" };
    if (state === "EXPIRED") return { status: "expired" };
    if (state !== "CREATED" && state !== "ACTIVE") return { status: "stale" };
    if (run.expiresAtMs?.N !== undefined && num(run, "expiresAtMs") <= now) return { status: "expired" };
    const job = await this.#get(this.#tables.jobs, { jobId: s(assignment.jobId) });
    if (!job || get(job, "state") !== "LEASED" || get(job, "generation") !== assignment.lease.generation ||
        get(job, "leaseToken") !== assignment.lease.token ||
        get(job, "runId") !== input.runId || get(job, "startId") !== assignment.interval.startId || get(job, "endId") !== assignment.interval.endId ||
        get(job, "campaignId") !== assignment.campaignId || get(job, "semanticsRevision") !== assignment.evaluator.semanticsRevision ||
        get(job, "buildId") !== assignment.evaluator.buildId) return { status: "stale" };
    if (num(job, "leaseExpiresAtMs") <= now) return { status: "expired" };
    const deadline = run.expiresAtMs?.N === undefined ? Number.MAX_SAFE_INTEGER : num(run, "expiresAtMs");
    const expiresAtMs = Math.min(now + input.leaseDurationMs, deadline);
    if (expiresAtMs <= now) return { status: "expired" };
    const renewed = parseAssignedInterval({ ...assignment, lease: { ...assignment.lease, expiresAt: iso(expiresAtMs) } });
    const outcome: LeaseRenewalOutcome = { status: "renewed", assignment: renewed };
    const nextRevision = (BigInt(get(job, "revision")) + 1n).toString();
    try {
      await this.#client.send(new TransactWriteItemsCommand({ TransactItems: [
        { Update: { TableName: this.#tables.jobs, Key: { jobId: s(assignment.jobId) },
          UpdateExpression: "SET #expiry = :newExpiry, #due = :newExpiry, #revision = :nextRevision",
          ConditionExpression: "#state = :leased AND #generation = :generation AND #token = :token AND #revision = :revision AND #expiry > :now",
          ExpressionAttributeNames: { "#expiry": "leaseExpiresAtMs", "#due": "leaseDueAtMs", "#revision": "revision", "#state": "state", "#generation": "generation", "#token": "leaseToken" },
          ExpressionAttributeValues: { ":newExpiry": n(expiresAtMs), ":nextRevision": s(nextRevision), ":leased": s("LEASED"),
            ":generation": s(assignment.lease.generation), ":token": s(assignment.lease.token), ":revision": s(get(job, "revision")), ":now": n(now) } } },
        { Update: { TableName: this.#tables.leaseRequests, Key: { requestKey: s(get(job, "leaseRequestKey")) },
          UpdateExpression: "SET #expiry = :expiry, #assignment = :assignment",
          ExpressionAttributeNames: { "#expiry": "expiresAtMs", "#assignment": "assignmentJson" },
          ExpressionAttributeValues: { ":expiry": n(expiresAtMs), ":assignment": s(JSON.stringify(renewed)) } } },
        { Put: { TableName: this.#tables.leaseRenewals, Item: { renewalKey: s(key), signature: s(signature), canonicalSignature: s(canonicalSignature),
          leaseDurationMs: n(input.leaseDurationMs), outcomeJson: s(JSON.stringify(outcome)), createdAtMs: n(now) },
          ConditionExpression: "attribute_not_exists(renewalKey)" } },
        { ConditionCheck: { TableName: this.#tables.runs, Key: { runId: s(input.runId) },
          ConditionExpression: "#owner = :owner AND (#state = :created OR #state = :active) AND #revision = :revision AND (attribute_not_exists(#deadline) OR #deadline > :now)",
          ExpressionAttributeNames: { "#owner": "ownerId", "#state": "state", "#revision": "revision", "#deadline": "expiresAtMs" },
          ExpressionAttributeValues: { ":owner": s(ownerId), ":created": s("CREATED"), ":active": s("ACTIVE"), ":revision": s(get(run, "revision")), ":now": n(now) } } },
      ] }));
      return outcome;
    } catch (error) {
      const resolved = await this.#get(this.#tables.leaseRenewals, { renewalKey: s(key) });
      if (resolved) {
        const storedCanonical = str(resolved, "canonicalSignature");
        if (storedCanonical !== undefined
          ? storedCanonical !== canonicalSignature || get(resolved, "leaseDurationMs") !== String(input.leaseDurationMs)
          : str(resolved, "signature") !== signature)
          throw new RangeError("renewal request ID conflicts with another request");
        return JSON.parse(get(resolved, "outcomeJson")) as LeaseRenewalOutcome;
      }
      if (isConflict(error)) return { status: "stale" };
      throw error;
    }
  }

  async returnRunPage(runId: string, ownerId: string, limit = this.#maxReturnPage, cursor?: string,
    reason: "stopped" | "run-expired" = "stopped"): Promise<RunLifecyclePage> {
    const run = await this.#ownedRun(runId, ownerId), bounded = Math.min(pageLimit(limit), this.#maxReturnPage);
    const after = cursorDecode(runId, cursor);
    const result = await this.#client.send(new QueryCommand({ TableName: this.#tables.jobs, IndexName: this.#runIndex,
      KeyConditionExpression: after ? "#run = :run AND #sort > :after" : "#run = :run",
      ExpressionAttributeNames: { "#run": "statusRunId", ...(after ? { "#sort": "statusJobSortKey" } : {}) },
      ExpressionAttributeValues: { ":run": s(runId), ...(after ? { ":after": s(after) } : {}) }, ScanIndexForward: true, Limit: bounded + 1 }));
    const hints = (result.Items ?? []) as Item[], page = hints.slice(0, bounded);
    let returnedCount = 0;
    for (const hint of page) {
      const jobId = get(hint, "jobId"), job = await this.#get(this.#tables.jobs, { jobId: s(jobId) });
      if (job && get(job, "runId") === runId && get(job, "state") === "LEASED" && await this.#returnJob(run, job, reason)) returnedCount++;
    }
    const nextCursor = hints.length > bounded && page.length ? cursorEncode(runId, get(page.at(-1)!, "statusJobSortKey")) : null;
    return { run: (await this.#runPort.getRun(runId))!, returnedCount, nextCursor };
  }

  /** Due-index results are hints; each candidate is strongly reread before return. */
  async recoverDueLeases(limit = 32, runId?: string, ownerId?: string): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError("recovery page size must be from 1 through 100");
    const now = this.#clock(); let processed = 0;
    if (runId && ownerId) {
      const run = await this.#ownedRun(runId, ownerId);
      if (run.expiresAtMs?.N !== undefined && num(run, "expiresAtMs") <= now &&
          ["CREATED", "ACTIVE", "PAUSED"].includes(get(run, "state")))
        await this.#setRunState(runId, ownerId, ["CREATED", "ACTIVE", "PAUSED"], "EXPIRED");
    }
    for (let shard = 0; shard < 16 && processed < limit; shard++) {
      const result = await this.#client.send(new QueryCommand({ TableName: this.#tables.jobs, IndexName: this.#dueIndex,
        KeyConditionExpression: "#shard = :shard AND #due <= :now", ExpressionAttributeNames: { "#shard": "leaseDueShard", "#due": "leaseDueAtMs" },
        ExpressionAttributeValues: { ":shard": s(String(shard).padStart(2, "0")), ":now": n(now) }, ScanIndexForward: true, Limit: limit - processed }));
      for (const hint of (result.Items ?? []) as Item[]) {
        const job = await this.#get(this.#tables.jobs, { jobId: s(get(hint, "jobId")) });
        if (!job || get(job, "state") !== "LEASED" || num(job, "leaseExpiresAtMs") > now || (runId && get(job, "runId") !== runId)) continue;
        const run = await this.#get(this.#tables.runs, { runId: s(get(job, "runId")) });
        if (!run || (ownerId && get(run, "ownerId") !== ownerId)) continue;
        const state = get(run, "state"), expiry = run.expiresAtMs?.N === undefined ? undefined : num(run, "expiresAtMs");
        const reason = state === "STOPPED" ? "stopped" : state === "EXPIRED" || state === "COMPLETED" || (expiry !== undefined && expiry <= now) ? "run-expired" : undefined;
        if (reason && await this.#returnJob(run, job, reason)) processed++;
        else if (!reason && ["CREATED", "ACTIVE"].includes(state) && await this.#returnJob(run, job, "expired")) processed++;
      }
    }
    return processed;
  }

  async #returnJob(run: Item, job: Item, reason: "expired" | "stopped" | "run-expired"): Promise<boolean> {
    const now = this.#clock(), jobId = get(job, "jobId"), generation = get(job, "generation");
    const start = parseDecimalUint(get(job, "startId"), "job.startId", UINT64_EXCLUSIVE_END);
    const end = parseDecimalUint(get(job, "endId"), "job.endId", UINT64_EXCLUSIVE_END), amount = end - start;
    if (amount <= 0n) throw new Error("leased interval must be non-empty");
    const nextGenerationValue = BigInt(generation) + 1n;
    if (nextGenerationValue >= UINT64_EXCLUSIVE_END) throw new RangeError("lease generation exhausted uint64 space");
    const nextGeneration = nextGenerationValue.toString(), newToken = hash([jobId, nextGeneration, now]);
    const campaignShard = `${get(job, "campaignId")}#${String(num(job, "shardIndex")).padStart(2, "0")}`;
    const readyId = `return:${jobId}:${nextGeneration}`, revision = "0", readyKey = start.toString().padStart(20, "0");
    const event = { version: 1, eventId: `ready:${readyId}:${revision}`, kind: "READY_INTERVAL", readyId, revision, campaignShard, readyKey };
    const outboxShard = String(createHash("sha256").update(event.eventId).digest()[0] % 16).padStart(2, "0");
    const runRevision = get(run, "revision"), nextRunRevision = (BigInt(runRevision) + 1n).toString();
    const allocated = parseDecimalUint(get(run, "allocatedCandidates"), "allocatedCandidates", UINT64_EXCLUSIVE_END);
    const units = BigInt(get(run, "outstandingUnits")), candidates = parseDecimalUint(get(run, "outstandingCandidates"), "outstandingCandidates", UINT64_EXCLUSIVE_END);
    if (allocated < amount || units < 1n || candidates < amount) throw new Error("run counters cannot cover the returned lease");
    try {
      await this.#client.send(new TransactWriteItemsCommand({ TransactItems: [
        { Update: { TableName: this.#tables.jobs, Key: { jobId: s(jobId) },
          UpdateExpression: "SET #state = :returned, #generation = :nextGeneration, #leaseToken = :newToken, #revision = :nextRevision REMOVE #statusRun, #statusSort, #dueShard, #dueAt",
          ConditionExpression: "#state = :leased AND #generation = :generation AND #token = :token AND #revision = :revision AND (#expiry <= :now OR :force = :true)",
          ExpressionAttributeNames: { "#state": "state", "#generation": "generation", "#leaseToken": "leaseToken", "#token": "leaseToken", "#revision": "revision", "#statusRun": "statusRunId", "#statusSort": "statusJobSortKey", "#dueShard": "leaseDueShard", "#dueAt": "leaseDueAtMs", "#expiry": "leaseExpiresAtMs" },
          ExpressionAttributeValues: { ":returned": s("RETURNED"), ":nextGeneration": s(nextGeneration), ":newToken": s(newToken), ":nextRevision": s((BigInt(get(job, "revision")) + 1n).toString()),
            ":leased": s("LEASED"), ":generation": s(generation), ":token": s(get(job, "leaseToken")), ":revision": s(get(job, "revision")),
            ":expiry": n(num(job, "leaseExpiresAtMs")), ":now": n(now), ":force": s(reason === "expired" ? "false" : "true"), ":true": s("true") } } },
        { Put: { TableName: this.#tables.returnedJobs, Item: { jobId: s(jobId), generation: s(generation), reason: s(reason), returnedAtMs: n(now) },
          ConditionExpression: "attribute_not_exists(jobId)" } },
        { Put: { TableName: this.#tables.readyIntervals, Item: { campaignShard: s(campaignShard), readyKey: s(readyKey), readyId: s(readyId),
          campaignId: s(get(job, "campaignId")), shardIndex: n(num(job, "shardIndex")), length: n(num(job, "length")), semanticsRevision: s(get(job, "semanticsRevision")),
          buildId: s(get(job, "buildId")), startId: s(start.toString()), endId: s(end.toString()), state: s("READY"), revision: s(revision),
          leaseGeneration: s(nextGeneration), createdAtMs: n(now) }, ConditionExpression: "attribute_not_exists(campaignShard) AND attribute_not_exists(readyKey)" } },
        { Put: { TableName: this.#tables.outbox, Item: { outboxId: s(event.eventId), eventId: s(event.eventId), kind: s("READY_INTERVAL"), payloadJson: s(JSON.stringify(event)),
          createdAtMs: n(now), dispatchState: s("PENDING"), generation: s("0"), dueAtMs: n(now), failureCount: n(0), pendingShard: s(outboxShard), pendingDueAtMs: n(now) },
          ConditionExpression: "attribute_not_exists(outboxId)" } },
        { Update: { TableName: this.#tables.runs, Key: { runId: s(get(run, "runId")) },
          UpdateExpression: "SET #allocated = :nextAllocated, #units = :nextUnits, #candidates = :nextCandidates, #revision = :nextRevision",
          ConditionExpression: "#owner = :owner AND #state = :state AND #revision = :revision AND #allocated = :allocated AND #units = :units AND #candidates = :candidates",
          ExpressionAttributeNames: { "#owner": "ownerId", "#state": "state", "#revision": "revision", "#allocated": "allocatedCandidates", "#units": "outstandingUnits", "#candidates": "outstandingCandidates" },
          ExpressionAttributeValues: { ":owner": s(get(run, "ownerId")), ":state": s(get(run, "state")), ":revision": s(runRevision), ":nextRevision": s(nextRunRevision),
            ":allocated": s(allocated.toString()), ":nextAllocated": s((allocated - amount).toString()), ":units": s(units.toString()), ":nextUnits": s((units - 1n).toString()),
            ":candidates": s(candidates.toString()), ":nextCandidates": s((candidates - amount).toString()) } } },
      ] }));
      return true;
    } catch (error) { if (isConflict(error)) return false; throw error; }
  }

  async #setRunState(runId: string, ownerId: string, allowed: string[], next: string): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const run = await this.#get(this.#tables.runs, { runId: s(runId) });
      if (!run || get(run, "ownerId") !== ownerId) throw new RangeError("run does not exist");
      const state = get(run, "state");
      if (state === next) return;
      if (!allowed.includes(state)) throw new RangeError(`cannot transition a ${state.toLowerCase()} run`);
      const now = this.#clock(), expiry = run.expiresAtMs?.N === undefined ? undefined : num(run, "expiresAtMs");
      const target = expiry !== undefined && expiry <= now ? "EXPIRED" : next;
      try {
        await this.#client.send(new TransactWriteItemsCommand({ TransactItems: [{ Update: { TableName: this.#tables.runs,
          Key: { runId: s(runId) }, UpdateExpression: "SET #state = :next, #revision = :nextRevision",
          ConditionExpression: "#owner = :owner AND #state = :state AND #revision = :revision",
          ExpressionAttributeNames: { "#owner": "ownerId", "#state": "state", "#revision": "revision" },
          ExpressionAttributeValues: { ":owner": s(ownerId), ":state": s(state), ":next": s(target), ":revision": s(get(run, "revision")),
            ":nextRevision": s((BigInt(get(run, "revision")) + 1n).toString()) } } }] }));
        return;
      } catch (error) {
        if (!isConflict(error)) throw error;
        const after = await this.#get(this.#tables.runs, { runId: s(runId) });
        if (after && get(after, "ownerId") === ownerId && get(after, "state") === target) return;
        if (attempt === 2) throw new RangeError("run lifecycle changed concurrently; retry from its current state", { cause: error });
      }
    }
  }
  async #ownedRun(runId: string, ownerId: string): Promise<Item> {
    const run = await this.#get(this.#tables.runs, { runId: s(runId) });
    if (!run || str(run, "ownerId") !== ownerId) throw new RangeError("run does not exist");
    return run;
  }
  async #get(table: string, key: Record<string, Attr>): Promise<Item | undefined> {
    const response = await this.#client.send(new GetItemCommand({ TableName: table, Key: key, ConsistentRead: true }));
    return response.Item as Item | undefined;
  }
}
