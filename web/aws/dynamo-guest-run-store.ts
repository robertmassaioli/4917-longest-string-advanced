import { GetItemCommand, TransactWriteItemsCommand } from "@aws-sdk/client-dynamodb";
import type { CreateRunInput, GuestSession, Run, RunStopCondition } from "../../coordinator/core/contracts.ts";
import type { GuestRunPort } from "../../coordinator/core/guest-run-port.ts";
import { normalizeRunCreateInput } from "../../coordinator/core/run-input.ts";

export interface DynamoGuestRunTables { guests: string; guestSessions: string; campaigns: string; runs: string; }
export interface DynamoGuestRunStoreOptions {
  client: { send(command: unknown): Promise<any> };
  tables: DynamoGuestRunTables;
  clock?: () => number;
}
type Item = Record<string, { S?: string; N?: string }>;
const s = (S: string) => ({ S });
const n = (N: number) => ({ N: String(N) });
const value = (item: Item | undefined, key: string) => item?.[key]?.S;
const isConflict = (error: unknown) => ["TransactionCanceledException", "ConditionalCheckFailedException", "TransactionConflictException"]
  .includes(String((error as { name?: unknown } | null)?.name ?? ""));

function required(item: Item, key: string): string {
  const result = value(item, key);
  if (result === undefined) throw new Error(`stored run is missing ${key}`);
  return result;
}
function safeMs(item: Item, key: string, requiredField = false): number | undefined {
  const raw = item[key]?.N;
  if (raw === undefined) {
    if (requiredField) throw new Error(`stored record is missing ${key}`);
    return undefined;
  }
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) throw new RangeError(`stored ${key} is not a canonical non-negative integer`);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) throw new RangeError(`stored ${key} exceeds safe integer range`);
  return parsed;
}
function iso(ms: number): string {
  if (!Number.isSafeInteger(ms) || ms < 0) throw new RangeError("clock must return non-negative safe integer milliseconds");
  return new Date(ms).toISOString();
}
function attrs(value: Run): Record<string, any> {
  const item: Record<string, any> = {
    runId: s(value.runId), guestId: s(value.guestId), ownerId: s(value.guestId), campaignId: s(value.campaignId),
    candidateAllowance: s(value.candidateAllowance), allocatedCandidates: s("0"), state: s("CREATED"), revision: s("0"),
    outstandingUnits: s("0"), outstandingCandidates: s("0"), submittedCandidates: s("0"),
    pendingIngestionCount: n(0),
    createdAtMs: n(Date.parse(value.createdAt)), campaignLength: n(0), stopConditionKind: s(value.stopCondition.kind),
  };
  if (value.stopCondition.kind === "duration") item.durationMs = n(value.stopCondition.durationMs);
  if (value.stopCondition.kind === "deadline") item.deadlineAtMs = n(Date.parse(value.stopCondition.deadlineAt));
  if (value.expiresAt !== null) item.expiresAtMs = n(Date.parse(value.expiresAt));
  return item;
}
function matches(existing: Run, requested: ReturnType<typeof normalizeRunCreateInput>): boolean {
  return existing.guestId === requested.guestId && existing.campaignId === requested.campaignId &&
    existing.candidateAllowance === requested.candidateAllowance && JSON.stringify(existing.stopCondition) === JSON.stringify(requested.stopCondition);
}

/** Dynamo adapter for guest identity and inert runs. Run creation has no allocation side effects. */
export class DynamoGuestRunStore implements GuestRunPort {
  readonly #client: DynamoGuestRunStoreOptions["client"];
  readonly #tables: DynamoGuestRunTables;
  readonly #clock: () => number;
  constructor(options: DynamoGuestRunStoreOptions) {
    for (const [name, table] of Object.entries(options.tables)) if (typeof table !== "string" || !table.trim()) throw new TypeError(`${name} table name is required`);
    if (new Set(Object.values(options.tables)).size !== 4) throw new RangeError("guest, session, campaign, and run tables must be distinct");
    this.#client = options.client; this.#tables = options.tables; this.#clock = options.clock ?? Date.now;
  }

  async createGuestSession(tokenHash: string, guestId: string): Promise<GuestSession> {
    if (!/^[a-f0-9]{64}$/.test(tokenHash)) throw new TypeError("tokenHash must be lowercase SHA-256 hex");
    if (typeof guestId !== "string" || guestId.length === 0) throw new TypeError("guestId must be a non-empty string");
    const prior = await this.#session(tokenHash);
    if (prior) {
      if (prior.guestId !== guestId) throw new RangeError("token hash already belongs to another guest");
      return prior;
    }
    const now = this.#clock(), createdAt = iso(now);
    try {
      await this.#client.send(new TransactWriteItemsCommand({ TransactItems: [
        { Put: { TableName: this.#tables.guests, Item: { guestId: s(guestId), createdAtMs: n(now) }, ConditionExpression: "attribute_not_exists(guestId)" } },
        { Put: { TableName: this.#tables.guestSessions, Item: { tokenHash: s(tokenHash), guestId: s(guestId), createdAtMs: n(now) }, ConditionExpression: "attribute_not_exists(tokenHash)" } },
      ] }));
      return { guestId, createdAt };
    } catch (error) {
      const resolved = await this.#session(tokenHash);
      if (resolved?.guestId === guestId) return resolved;
      if (isConflict(error)) throw new RangeError("guest ID or session token hash already exists", { cause: error });
      throw error;
    }
  }

  async guestForTokenHash(tokenHash: string): Promise<string | undefined> {
    if (!/^[a-f0-9]{64}$/.test(tokenHash)) return undefined;
    return (await this.#session(tokenHash))?.guestId;
  }

  async createRun(input: CreateRunInput): Promise<Run> {
    if (!input || typeof input !== "object") throw new TypeError("run input must be an object");
    if (typeof input.runId !== "string" || !input.runId) throw new TypeError("runId must be a non-empty string");
    const campaignResponse = await this.#client.send(new GetItemCommand({ TableName: this.#tables.campaigns,
      Key: { campaignId: s(input.campaignId) }, ConsistentRead: true }));
    const campaign = campaignResponse.Item as Item | undefined;
    if (!campaign) throw new RangeError("campaign does not exist");
    const lengthRaw = campaign.length?.N;
    if (!lengthRaw || !/^(0|[1-9][0-9]*)$/.test(lengthRaw)) throw new Error("campaign length is missing or invalid");
    const length = Number(lengthRaw);
    if (!Number.isSafeInteger(length)) throw new RangeError("campaign length is outside safe integer range");
    const semanticsRevision = value(campaign, "semanticsRevision");
    const buildId = value(campaign, "buildId");
    if (!semanticsRevision || !buildId) throw new Error("campaign evaluator identity is missing");
    const normalized = normalizeRunCreateInput(input, length, this.#clock());
    const existing = await this.getRun(input.runId);
    if (existing) {
      if (!matches(existing, normalized)) throw new RangeError("run ID already exists with different content");
      return existing;
    }
    const run: Run = { runId: normalized.runId, guestId: normalized.guestId, campaignId: normalized.campaignId,
      candidateAllowance: normalized.candidateAllowance, allocatedCandidates: "0", state: "created", createdAt: iso(normalized.createdAtMs),
      stopCondition: normalized.stopCondition, expiresAt: normalized.expiresAtMs === undefined ? null : iso(normalized.expiresAtMs) };
    const item = attrs(run);
    item.campaignLength = n(length);
    item.semanticsRevision = s(semanticsRevision);
    item.buildId = s(buildId);
    try {
      await this.#client.send(new TransactWriteItemsCommand({ TransactItems: [
        { ConditionCheck: { TableName: this.#tables.campaigns, Key: { campaignId: s(normalized.campaignId) },
          ConditionExpression: "#length = :length AND #semanticsRevision = :semanticsRevision AND #buildId = :buildId",
          ExpressionAttributeNames: { "#length": "length", "#semanticsRevision": "semanticsRevision", "#buildId": "buildId" },
          ExpressionAttributeValues: { ":length": n(length), ":semanticsRevision": s(semanticsRevision), ":buildId": s(buildId) } } },
        { ConditionCheck: { TableName: this.#tables.guests, Key: { guestId: s(normalized.guestId) },
          ConditionExpression: "attribute_exists(guestId)" } },
        { Put: { TableName: this.#tables.runs, Item: item, ConditionExpression: "attribute_not_exists(runId)" } },
      ] }));
      return run;
    } catch (error) {
      const after = await this.getRun(normalized.runId).catch(() => undefined);
      if (after && matches(after, normalized)) return after;
      if (isConflict(error)) throw new RangeError(after ? "run ID already exists with different content" : "guest does not exist or run ID already exists", { cause: error });
      throw error;
    }
  }

  async getRun(runId: string): Promise<Run | undefined> {
    if (typeof runId !== "string" || runId.length === 0) throw new TypeError("runId must be a non-empty string");
    const response = await this.#client.send(new GetItemCommand({ TableName: this.#tables.runs,
      Key: { runId: s(runId) }, ConsistentRead: true }));
    const item = response.Item as Item | undefined;
    if (!item) return undefined;
    const createdAtMs = safeMs(item, "createdAtMs", true)!;
    const kind = required(item, "stopConditionKind");
    let stopCondition: RunStopCondition;
    if (kind === "duration") stopCondition = { kind, durationMs: safeMs(item, "durationMs", true)! };
    else if (kind === "deadline") stopCondition = { kind, deadlineAt: iso(safeMs(item, "deadlineAtMs", true)!) };
    else if (kind === "manual" || kind === "count") stopCondition = { kind };
    else throw new Error("stored run stop condition is invalid");
    const expiresAtMs = safeMs(item, "expiresAtMs");
    const storedState = required(item, "state");
    const states: Record<string, Run["state"]> = { CREATED: "created", ACTIVE: "active", PAUSED: "paused", STOPPED: "stopped", EXPIRED: "expired", COMPLETED: "completed" };
    const state = states[storedState];
    if (!state) throw new Error("stored run state is invalid");
    return { runId: required(item, "runId"), guestId: required(item, "guestId"), campaignId: required(item, "campaignId"),
      candidateAllowance: required(item, "candidateAllowance"), allocatedCandidates: required(item, "allocatedCandidates"),
      state: expiresAtMs !== undefined && expiresAtMs <= this.#clock() && ["created", "active", "paused"].includes(state) ? "expired" : state,
      createdAt: iso(createdAtMs), stopCondition,
      expiresAt: expiresAtMs === undefined ? null : iso(expiresAtMs) };
  }

  async #session(tokenHash: string): Promise<GuestSession | undefined> {
    const response = await this.#client.send(new GetItemCommand({ TableName: this.#tables.guestSessions,
      Key: { tokenHash: s(tokenHash) }, ConsistentRead: true }));
    const item = response.Item as Item | undefined;
    if (!item) return undefined;
    return { guestId: required(item, "guestId"), createdAt: iso(safeMs(item, "createdAtMs", true)!) };
  }
}
