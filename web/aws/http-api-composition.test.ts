import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DeleteItemCommand, GetItemCommand, PutItemCommand, QueryCommand, TransactWriteItemsCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { canonicalUnitResultBytes, parseCanonicalUnitResult } from "../../shared/domain.ts";
import { createGuestApiComposition, validateGuestApiConfig, type GuestApiConfig } from "./guest-api-composition.ts";
import { loadGuestApiConfig } from "./http-api-lambda.ts";

type Attr = { S?: string; N?: string; BOOL?: boolean; NULL?: boolean };
type Item = Record<string, Attr>;
const s = (S: string): Attr => ({ S });
const n = (N: number | string): Attr => ({ N: String(N) });
const raw = (value: Attr | undefined) => value?.S ?? value?.N;

class FakeDynamo {
  readonly tables = new Map<string, Map<string, Item>>();
  readonly keys: Record<string, string[]>;
  constructor(keys: Record<string, string[]>) { this.keys = keys; }
  seed(table: string, item: Item) { this.#table(table).set(this.#key(table, item), structuredClone(item)); }
  async send(command: unknown): Promise<any> {
    if (command instanceof GetItemCommand) {
      const input = command.input, item = this.#table(input.TableName).get(this.#key(input.TableName, input.Key));
      return item ? { Item: structuredClone(item) } : {};
    }
    if (command instanceof PutItemCommand) {
      const input = command.input, table = this.#table(input.TableName), key = this.#key(input.TableName, input.Item);
      if (input.ConditionExpression?.includes("attribute_not_exists") && table.has(key)) throw this.#conditional();
      table.set(key, structuredClone(input.Item)); return {};
    }
    if (command instanceof QueryCommand) return this.#query(command.input);
    if (command instanceof TransactWriteItemsCommand) {
      for (const operation of command.input.TransactItems ?? []) this.#apply(operation);
      return {};
    }
    if (command instanceof UpdateItemCommand) { this.#update(command.input); return {}; }
    if (command instanceof DeleteItemCommand) {
      const input = command.input; this.#table(input.TableName).delete(this.#key(input.TableName, input.Key)); return {};
    }
    throw new Error(`unsupported Dynamo command ${command?.constructor?.name}`);
  }
  #table(name: string) { let table = this.tables.get(name); if (!table) this.tables.set(name, table = new Map()); return table; }
  #key(table: string, item: Item) {
    const attributes = this.keys[table]; if (!attributes) throw new Error(`missing key schema for ${table}`);
    return attributes.map(key => `${key}=${raw(item[key]) ?? "<missing>"}`).join("|");
  }
  #conditional() { return Object.assign(new Error("conditional failure"), { name: "TransactionCanceledException" }); }
  #apply(operation: any) {
    if (operation.ConditionCheck) {
      const row = operation.ConditionCheck, existing = this.#table(row.TableName).get(this.#key(row.TableName, row.Key));
      if (!existing) throw this.#conditional();
    }
    if (operation.Put) {
      const row = operation.Put, table = this.#table(row.TableName), key = this.#key(row.TableName, row.Item);
      if (row.ConditionExpression?.includes("attribute_not_exists") && table.has(key)) throw this.#conditional();
      table.set(key, structuredClone(row.Item));
    }
    if (operation.Delete) {
      const row = operation.Delete; this.#table(row.TableName).delete(this.#key(row.TableName, row.Key));
    }
    if (operation.Update) this.#update(operation.Update);
  }
  #update(input: any) {
    const table = this.#table(input.TableName), key = this.#key(input.TableName, input.Key);
    const item = structuredClone(table.get(key) ?? input.Key) as Item;
    const names = input.ExpressionAttributeNames ?? {}, values = input.ExpressionAttributeValues ?? {};
    const attribute = (token: string) => names[token] ?? token;
    const value = (token: string): Attr => {
      if (!(token in values)) throw new Error(`fake Dynamo update missing expression value ${token}`);
      return structuredClone(values[token]);
    };
    const expression = String(input.UpdateExpression ?? "");
    const setMatch = /(?:^|\s)SET\s+([\s\S]*?)(?=\s(?:ADD|REMOVE|DELETE)\s|$)/.exec(expression);
    if (setMatch) for (const assignment of setMatch[1].split(/,\s*/)) {
      const match = /^([^\s=]+)\s*=\s*([\s\S]+)$/.exec(assignment); if (!match) throw new Error(`unsupported SET ${assignment}`);
      const field = attribute(match[1]), rhs = match[2].trim();
      const arithmetic = /^(#[\w]+|[\w]+)\s*\+\s*(:[\w]+)$/.exec(rhs);
      if (arithmetic) {
        const left = item[attribute(arithmetic[1])], right = value(arithmetic[2]);
        item[field] = n(Number(raw(left) ?? "0") + Number(raw(right)));
      } else if (/^if_not_exists\(/.test(rhs)) {
        const matchDefault = /^if_not_exists\(([^,]+),\s*(:[\w]+)\)\s*\+\s*(:[\w]+)$/.exec(rhs);
        if (matchDefault) {
          const current = item[attribute(matchDefault[1].trim())], initial = value(matchDefault[2]), increment = value(matchDefault[3]);
          item[field] = n(Number(raw(current ?? initial)) + Number(raw(increment)));
        } else throw new Error(`unsupported if_not_exists expression ${rhs}`);
      } else item[field] = value(rhs);
    }
    const addMatch = /(?:^|\s)ADD\s+([\s\S]*?)(?=\s(?:SET|REMOVE|DELETE)\s|$)/.exec(expression);
    if (addMatch) for (const addition of addMatch[1].split(/,\s*/)) {
      const match = /^([^\s]+)\s+(:[\w]+)$/.exec(addition); if (!match) throw new Error(`unsupported ADD ${addition}`);
      const field = attribute(match[1]), prior = Number(raw(item[field]) ?? "0"), delta = Number(raw(value(match[2])));
      item[field] = n(prior + delta);
    }
    const removeMatch = /(?:^|\s)REMOVE\s+([\s\S]*?)(?=\s(?:SET|ADD|DELETE)\s|$)/.exec(expression);
    if (removeMatch) for (const token of removeMatch[1].split(/,\s*/)) delete item[attribute(token.trim())];
    table.set(key, item);
  }
  #query(input: any) {
    const names = input.ExpressionAttributeNames ?? {}, values = input.ExpressionAttributeValues ?? {};
    const expression = String(input.KeyConditionExpression ?? "");
    const comparisons = [...expression.matchAll(/([^\s]+)\s*(=|>=|<=|>|<)\s*(:[\w]+)/g)];
    const rows = [...this.#table(input.TableName).values()].filter(item => comparisons.every(match => {
      const field = names[match[1]] ?? match[1], left = raw(item[field]), right = raw(values[match[3]]);
      if (left === undefined || right === undefined) return false;
      const cmp = /^\d+$/.test(left) && /^\d+$/.test(right) ? (BigInt(left) < BigInt(right) ? -1 : BigInt(left) > BigInt(right) ? 1 : 0) : left.localeCompare(right);
      return match[2] === "=" ? cmp === 0 : match[2] === ">" ? cmp > 0 : match[2] === ">=" ? cmp >= 0 : match[2] === "<" ? cmp < 0 : cmp <= 0;
    }));
    const sort = /AND\s+([^\s]+)\s*(?:>|>=|<|<=)/.exec(expression)?.[1];
    if (sort) { const field = names[sort] ?? sort; rows.sort((a, b) => (raw(a[field]) ?? "").localeCompare(raw(b[field]) ?? "")); }
    const limit = input.Limit ?? rows.length;
    return { Items: rows.slice(0, limit).map(item => structuredClone(item)) };
  }
}

const config: GuestApiConfig = {
  publicOrigin: "https://volunteer.example",
  tables: { accounts: "accounts", accountSessions: "account-sessions", guestAccountClaims: "guest-account-claims", oauthLoginAttempts: "oauth-login-attempts",
    betterAuth: "better-auth", betterAuthAccountMappings: "better-auth-account-mappings",
    contributionIdentityLinks: "contribution-links", contributionSnapshots: "contribution-snapshots", contributionLedger: "contribution-ledger",
    contributionAliases: "contribution-aliases", contributionSuppressed: "contribution-suppressed", contributionSnapshotBuild: "contribution-build",
    guests: "guests", guestSessions: "sessions", campaigns: "campaigns", runs: "runs", allocationShards: "shards",
    readyIntervals: "ready", jobs: "jobs", leaseRequests: "lease-requests", outbox: "outbox", leaseRenewals: "renewals",
    returnedJobs: "returned", receipts: "receipts", reportedCoverage: "coverage", verificationPlans: "plans",
    verificationClaims: "claims", replayJobs: "replays" },
  indexes: { jobsByRun: "jobs-by-run", jobsByLeaseDue: "jobs-by-due", receiptsByRun: "receipts-by-run",
    evidenceByRun: "evidence-by-run", claimsBySubmission: "claims-by-submission", verificationPlanPending: "plans-pending" },
  campaigns: [{ campaignId: "campaign", length: 2, evaluator: { semanticsRevision: "sem-v1", buildId: "build-v1" } }],
  leasePolicy: { leaseDurationMs: 60_000, leaseRenewalIntervalMs: 20_000, maxCandidatesPerUnit: "2",
    maxOutstandingUnits: 2, maxOutstandingCandidates: "4" }, allocationChunkCandidates: "4",
};
const keySchema = Object.fromEntries(Object.entries({ guests: ["guestId"], sessions: ["tokenHash"], campaigns: ["campaignId"], runs: ["runId"],
  shards: ["shardId"], ready: ["campaignShard", "readyKey"], jobs: ["jobId"], "lease-requests": ["requestKey"], outbox: ["outboxId"],
  renewals: ["renewalKey"], returned: ["returnKey"], receipts: ["submissionId"], coverage: ["jobId"], plans: ["planId"], claims: ["claimId"],
  replays: ["replayId"], "contribution-ledger": ["eventKey"], "contribution-aliases": ["accountId"],
  "contribution-links": ["identityKey"], "contribution-suppressed": ["identityKey"],
  "contribution-snapshots": ["snapshotKey"], "contribution-build": ["buildKey"] }));

function apiEvent(method: string, rawPath: string, headers: Record<string, string> = {}, body?: unknown, rawQueryString?: string) {
  return { requestContext: { http: { method, protocol: "HTTP/1.1" } }, rawPath, rawQueryString,
    headers: { host: "volunteer.example", origin: "https://volunteer.example", "x-forwarded-proto": "https", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
}
function tokenCookie(response: any) { return response.headers["set-cookie"].split(";", 1)[0]; }

test("production config loader validates bounded campaign discovery and policy", () => {
  const campaignPath = new URL("./guest-campaigns.json", import.meta.url);
  const campaignJson = readFileSync(campaignPath, "utf8");
  const campaigns = JSON.parse(campaignJson);
  const env: Record<string, string> = { PUBLIC_ORIGIN: config.publicOrigin, CAMPAIGNS_FILE: campaignPath.pathname,
    CAMPAIGNS_SHA256: createHash("sha256").update(campaignJson).digest("hex"),
    LEASE_DURATION_MS: "60000", LEASE_RENEWAL_INTERVAL_MS: "20000", MAX_CANDIDATES_PER_UNIT: "2",
    MAX_OUTSTANDING_UNITS: "2", MAX_OUTSTANDING_CANDIDATES: "4" };
  for (const key of Object.keys(config.tables)) env[`${key.replace(/[A-Z]/g, m => `_${m}`).toUpperCase()}_TABLE`] = config.tables[key as keyof typeof config.tables];
  for (const [key, value] of Object.entries({ JOBS_BY_RUN: config.indexes.jobsByRun, JOBS_BY_LEASE_DUE: config.indexes.jobsByLeaseDue,
    RECEIPTS_BY_RUN: config.indexes.receiptsByRun, EVIDENCE_BY_RUN: config.indexes.evidenceByRun,
    CLAIMS_BY_SUBMISSION: config.indexes.claimsBySubmission, VERIFICATION_PLAN_PENDING: config.indexes.verificationPlanPending })) env[`${key}_INDEX`] = value;
  assert.deepEqual(loadGuestApiConfig(env), { ...config, campaigns, allocationChunkCandidates: "65536" });
  assert.throws(() => loadGuestApiConfig({ ...env, CAMPAIGNS_SHA256: "0".repeat(64) }), /digest/);
  assert.throws(() => validateGuestApiConfig({ ...config, campaigns: Array(101).fill(config.campaigns[0]) }), /between 1 and 100/);
});

test("real Dynamo adapters compose through HTTP: guest, run, leases, receipts, paged status/evidence, and ownership", async () => {
  const db = new FakeDynamo(keySchema), now = 1_800_000_000_000;
  db.seed(config.tables.campaigns, { campaignId: s("campaign"), length: n(2), semanticsRevision: s("sem-v1"), buildId: s("build-v1") });
  let gatewayId = 0, tokenNumber = 0;
  const composition = createGuestApiComposition({ client: db, config, clock: () => now,
    idFactory: () => `api-id-${++gatewayId}`, tokenFactory: () => `${++tokenNumber === 1 ? "a" : "b"}`.repeat(43) });
  const { handler } = composition;
  const notReady = await handler(apiEvent("GET", "/api/leaderboard/contributions", {}, undefined, "limit=500"));
  assert.equal(notReady.statusCode, 200);
  assert.deepEqual(JSON.parse(notReady.body), { refreshedAtMs: 0, rows: [] });
  assert.equal(notReady.headers["set-cookie"], undefined);
  const invalidLimit = await handler(apiEvent("GET", "/api/leaderboard/contributions", {}, undefined, "limit=0"));
  assert.equal(invalidLimit.statusCode, 400);
  const sessionA = await handler(apiEvent("POST", "/api/guest-session"));
  const cookieA = tokenCookie(sessionA);
  const created = await handler(apiEvent("POST", "/api/runs", { cookie: cookieA }, { campaignId: "campaign", candidateAllowance: "4" }));
  assert.equal(created.statusCode, 201);
  const runId = JSON.parse(created.body).run.runId as string;
  const submissions: string[] = [];
  for (let i = 0; i < 4; i++) {
    const leaseResponse = await handler(apiEvent("POST", `/api/runs/${runId}/lease`, { cookie: cookieA },
      { requestId: `lease-${i}`, requestedCandidates: "1" }));
    assert.equal(leaseResponse.statusCode, 200);
    const assignment = JSON.parse(leaseResponse.body).assignment;
    assert.equal(JSON.parse(leaseResponse.body).status, "leased");
    if (i >= 2) continue;
    const submissionId = `submission-${i}`; submissions.push(submissionId);
    const unparsed = { protocolVersion: 1, kind: "unit-result", jobId: assignment.jobId, campaignId: assignment.campaignId,
      runId, length: assignment.length, interval: assignment.interval, leaseGeneration: assignment.lease.generation,
      evaluator: assignment.evaluator, outcomes: { halted: "1", cycled: "0", pruned: "0", errors: "0" }, bestScore: null, winners: [] };
    const parsed = parseCanonicalUnitResult(unparsed, assignment);
    const { validation: _validation, ...result } = parsed;
    const contentHash = createHash("sha256").update(canonicalUnitResultBytes(result), "utf8").digest("hex");
    const receipt = await handler(apiEvent("POST", `/api/runs/${runId}/results`, { cookie: cookieA }, { submissionId, assignment, result, contentHash }));
    assert.equal(receipt.statusCode, 202, receipt.body);
    const accepted = await composition.stores.ingestion.accept({ eventId: `ingest:${submissionId}`, submissionId, jobId: assignment.jobId });
    assert.equal(accepted.reported, true);
  }

  const first = await handler(apiEvent("GET", `/api/runs/${runId}`, { cookie: cookieA }, undefined, "limit=1&receiptLimit=1&evidenceLimit=1"));
  assert.equal(first.statusCode, 200, first.body);
  const pageA = JSON.parse(first.body);
  assert.equal(pageA.receipts.items.length, 1); assert.ok(pageA.receipts.nextCursor);
  assert.equal(pageA.evidence.items.length, 1); assert.ok(pageA.evidence.nextCursor);
  assert.equal(pageA.outstandingUnits, 2); assert.equal(pageA.submittedCandidates, "2");
  const second = await handler(apiEvent("GET", `/api/runs/${runId}`, { cookie: cookieA }, undefined,
    `limit=1&cursor=${encodeURIComponent(pageA.nextCursor)}&receiptLimit=1&receiptCursor=${encodeURIComponent(pageA.receipts.nextCursor)}&evidenceLimit=1&evidenceCursor=${encodeURIComponent(pageA.evidence.nextCursor)}`));
  assert.equal(second.statusCode, 200, second.body);
  const pageB = JSON.parse(second.body);
  assert.equal(pageB.receipts.items.length, 1); assert.equal(pageB.receipts.nextCursor, null);
  assert.equal(pageB.evidence.items.length, 1); assert.equal(pageB.evidence.nextCursor, null);
  assert.deepEqual(new Set([pageA.receipts.items[0].submissionId, pageB.receipts.items[0].submissionId]), new Set(submissions));
  assert.deepEqual(new Set([pageA.evidence.items[0].submissionId, pageB.evidence.items[0].submissionId]), new Set(submissions));

  const sessionB = await handler(apiEvent("POST", "/api/guest-session"));
  const cookieB = tokenCookie(sessionB);
  assert.equal((await handler(apiEvent("GET", `/api/runs/${runId}`, { cookie: cookieB }))).statusCode, 404);
  assert.equal((await handler(apiEvent("POST", `/api/runs/${runId}/results`, { cookie: cookieB }, {}))).statusCode, 404);
});
