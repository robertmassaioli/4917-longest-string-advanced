import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { GuestRunPort } from "../../coordinator/core/guest-run-port.ts";
import { accountSessionTokenHash } from "../../shared/account-login.ts";
import { CANDIDATE_RANGE_SIZE, DEFAULT_CANDIDATES_PER_SECOND, estimatedLeaseDurationMs, MAX_LEASE_DURATION_MS } from "../../shared/domain.ts";
import { createGuestRunApiGatewayHandler } from "./guest-run-api-gateway.ts";

const originHeaders = { origin: "https://example.test", host: "example.test", "x-forwarded-proto": "https" };
function event(method: string, path: string, extra: Record<string, unknown> = {}) {
  return { requestContext: { http: { method, protocol: "HTTP/1.1" } }, rawPath: path, headers: { ...originHeaders }, ...extra };
}
function cookie(response: { headers?: Record<string, string> }): string { return response.headers?.["set-cookie"]?.split(";")[0] ?? ""; }

test("guest-session returns secure cookie while persisting only its SHA-256 hash", async () => {
  let savedHash = "";
  const port: GuestRunPort = {
    createGuestSession(hash, guestId) { savedHash = hash; return { guestId, createdAt: "2026-01-01T00:00:00.000Z" }; },
    guestForTokenHash: hash => hash === savedHash ? "guest-1" : undefined,
    createRun: () => { throw new Error("unused"); }, getRun: () => undefined,
  };
  const handler = createGuestRunApiGatewayHandler({ publicOrigin: "https://example.test", port, tokenFactory: () => "x".repeat(43), idFactory: () => "guest-1" });
  const response = await handler(event("POST", "/api/guest-session", { body: "" }));
  assert.equal(response.statusCode, 201);
  assert.equal(savedHash, createHash("sha256").update("x".repeat(43)).digest("hex"));
  assert.equal(JSON.stringify(response).includes(savedHash), false);
  assert.match(response.headers["set-cookie"], /HttpOnly/);
  assert.match(response.headers["set-cookie"], /Secure/);
  assert.match(response.headers["set-cookie"], /SameSite=Lax/);
  assert.match(cookie(response), /^p18_guest=x{43}$/);
});

test("account session endpoint exposes only authentication state and logout revokes the opaque session", async () => {
  const token = "account-session-token-abcdefghijklmnopqrstuvwxyz0123456789";
  const hash = accountSessionTokenHash(token); let revokedHash = "";
  const accounts = { accountForSession: async (candidate: string) => candidate === hash ? "account-private-id" : undefined,
    revokeSession: async (candidate: string) => { revokedHash = candidate; return candidate === hash; } } as any;
  const handler = createGuestRunApiGatewayHandler({ publicOrigin: "https://example.test",
    port: { createGuestSession: () => ({ guestId: "guest", createdAt: "2026-01-01T00:00:00.000Z" }),
      guestForTokenHash: () => undefined, createRun: () => { throw new Error("unused"); }, getRun: () => undefined },
    accountAuth: { accounts, login: {} as any, guestForTokenHash: () => undefined } });
  const valid = await handler(event("GET", "/api/account/session", { headers: { cookie: `p18_account=${token}` } }));
  assert.equal(valid.statusCode, 200); assert.deepEqual(JSON.parse(valid.body), { authenticated: true });
  assert.equal(valid.body.includes("account-private-id"), false);
  const missing = await handler(event("GET", "/api/account/session"));
  assert.equal(missing.statusCode, 401); assert.deepEqual(JSON.parse(missing.body), { authenticated: false });
  const logout = await handler(event("POST", "/api/account/logout", { headers: { ...originHeaders, cookie: `p18_account=${token}` }, body: "{}" }));
  assert.equal(logout.statusCode, 204); assert.equal(revokedHash, hash); assert.match(logout.headers["set-cookie"], /SameSite=Lax/);
});

test("run create/read uses cookie ownership, enforces same-origin writes, and conceals foreign runs", async () => {
  const sessions = new Map<string, string>();
  const runs = new Map<string, any>();
  let id = 0;
  const port: GuestRunPort = {
    createGuestSession(hash, guestId) { sessions.set(hash, guestId); return { guestId, createdAt: "2026-01-01T00:00:00.000Z" }; },
    guestForTokenHash: hash => sessions.get(hash),
    createRun(input) {
      const run = { ...input, candidateAllowance: input.candidateAllowance ?? "256", allocatedCandidates: "0", state: "created",
        createdAt: "2026-01-01T00:00:00.000Z", stopCondition: input.stopCondition ?? { kind: "manual" }, expiresAt: null };
      runs.set(input.runId, run); return run;
    },
    getRun: runId => runs.get(runId),
  };
  const handler = createGuestRunApiGatewayHandler({ publicOrigin: "https://example.test", port, tokenFactory: () => "a".repeat(43), idFactory: () => ++id === 1 ? "guest-a" : "run-a" });
  const createdGuest = await handler(event("POST", "/api/guest-session", { body: "{}" }));
  const authCookie = cookie(createdGuest);
  const created = await handler(event("POST", "/api/runs", { headers: { ...originHeaders, cookie: authCookie }, body: JSON.stringify({ campaignId: "campaign", candidateAllowance: "18446744073709551616" }) }));
  assert.equal(created.statusCode, 201);
  assert.equal(runs.get("run-a").guestId, "guest-a");
  assert.equal(runs.get("run-a").candidateAllowance, "18446744073709551616");
  assert.equal(runs.get("run-a").allocatedCandidates, "0");
  const own = await handler(event("GET", "/api/runs/run-a", { headers: { cookie: authCookie } }));
  assert.equal(own.statusCode, 200);
  const otherToken = "b".repeat(43), otherHash = createHash("sha256").update(otherToken).digest("hex");
  sessions.set(otherHash, "guest-b");
  const foreign = await handler(event("GET", "/api/runs/run-a", { headers: { cookie: `p18_guest=${otherToken}` } }));
  const unknown = await handler(event("GET", "/api/runs/not-found", { headers: { cookie: `p18_guest=${otherToken}` } }));
  assert.equal(foreign.statusCode, 404);
  assert.deepEqual(JSON.parse(foreign.body), JSON.parse(unknown.body));
  assert.equal((await handler(event("POST", "/api/runs", { headers: { ...originHeaders, origin: "https://attacker.test", cookie: authCookie }, body: JSON.stringify({ campaignId: "campaign" }) }))).statusCode, 403);
  assert.equal((await handler(event("POST", "/api/runs", { headers: { cookie: authCookie }, body: JSON.stringify({ campaignId: "campaign" }) }))).statusCode, 403);
});

test("run endpoint rejects malformed fields, zero allowance, invalid stop conditions, and unauthorized writes", async () => {
  const port: GuestRunPort = { createGuestSession: () => ({ guestId: "g", createdAt: "2026-01-01T00:00:00.000Z" }),
    guestForTokenHash: () => "g", createRun: () => { throw new Error("must not create"); }, getRun: () => undefined };
  const handler = createGuestRunApiGatewayHandler({ publicOrigin: "https://example.test", port });
  assert.equal((await handler(event("POST", "/api/runs", { headers: originHeaders, body: "{}" }))).statusCode, 401);
  const auth = { ...originHeaders, cookie: "p18_guest=" + "a".repeat(43) };
  assert.equal((await handler(event("POST", "/api/runs", { headers: auth, body: JSON.stringify({ campaignId: "c", guestId: "attacker" }) }))).statusCode, 400);
  assert.equal((await handler(event("POST", "/api/runs", { headers: auth, body: JSON.stringify({ campaignId: "c", candidateAllowance: "0" }) }))).statusCode, 400);
  assert.equal((await handler(event("POST", "/api/runs", { headers: auth, body: JSON.stringify({ campaignId: "c", stopCondition: { kind: "duration", durationMs: 1, ignored: true } }) }))).statusCode, 400);
});

test("lease route authenticates by cookie, enforces same-origin, and ignores body ownership fields", async () => {
  const token = "z".repeat(43); let received: any;
  const port: GuestRunPort = { createGuestSession: () => ({ guestId: "unused", createdAt: "2026-01-01T00:00:00.000Z" }),
    guestForTokenHash: hash => hash === createHash("sha256").update(token).digest("hex") ? "guest-owner" : undefined,
    createRun: () => { throw new Error("unused"); }, getRun: () => undefined };
  const handler = createGuestRunApiGatewayHandler({ publicOrigin: "https://example.test", port, leasePort: { leaseOutcome(request, ownerId) {
    received = { request, ownerId }; return { status: "waiting" };
  } } });
  const path = "/api/runs/run-1/lease", auth = { ...originHeaders };
  const response = await handler(event("POST", path, { headers: { ...auth, "idempotency-key": "request-1" },
    cookies: [`p18_guest=${token}`], body: JSON.stringify({ requestedRanges: 1 }) }));
  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), { status: "waiting" });
  assert.deepEqual(received, { request: { runId: "run-1", requestId: "request-1", requestedCandidates: CANDIDATE_RANGE_SIZE.toString(),
    requestedRanges: 1, leaseDurationMs: estimatedLeaseDurationMs(1, DEFAULT_CANDIDATES_PER_SECOND),
    maxOutstandingUnits: 10, maxOutstandingCandidates: "687194767360" }, ownerId: "guest-owner" });
  assert.equal((await handler(event("POST", path, { headers: { ...auth, origin: "https://attacker.test" }, body: "{}" }))).statusCode, 403);
  assert.equal((await handler(event("POST", path, { headers: auth, cookies: [`p18_guest=${token}`], body: JSON.stringify({ runId: "other", requestId: "r", requestedCandidates: "1" }) }))).statusCode, 400);
  assert.equal((await handler(event("POST", path, { headers: auth, cookies: [`p18_guest=${token}`], body: JSON.stringify({ requestId: "r", requestedCandidates: "1", leaseDurationMs: 1 }) }))).statusCode, 400);
  assert.equal((await handler(event("POST", path, { headers: originHeaders, body: "{}" }))).statusCode, 401);
});

test("configured public origin and HTTP API v2 cookies are required for writes", async () => {
  const token = "o".repeat(43);
  const port: GuestRunPort = { createGuestSession: () => ({ guestId: "unused", createdAt: "2026-01-01T00:00:00.000Z" }),
    guestForTokenHash: hash => hash === createHash("sha256").update(token).digest("hex") ? "owner" : undefined,
    createRun: () => { throw new Error("unused"); }, getRun: () => undefined };
  const handler = createGuestRunApiGatewayHandler({ publicOrigin: "https://public.example", port,
    leasePort: { leaseOutcome: async () => ({ status: "waiting" }) } });
  const response = await handler(event("POST", "/api/runs/run/lease", {
    headers: { host: "attacker.example", origin: "https://public.example", "x-forwarded-proto": "https", "idempotency-key": "r" },
    cookies: [`p18_guest=${token}`], body: JSON.stringify({ requestedRanges: 1 }) }));
  assert.equal(response.statusCode, 200);
  assert.equal((await handler(event("POST", "/api/runs/run/lease", { headers: { ...originHeaders, origin: "https://example.test" },
    cookies: [`p18_guest=${token}`], body: JSON.stringify({ requestId: "r", requestedCandidates: "1" }) }))).statusCode, 403);
});

test("browser config and campaign discovery use the local API response shapes", async () => {
  const port: GuestRunPort = { createGuestSession: () => ({ guestId: "unused", createdAt: "2026-01-01T00:00:00.000Z" }),
    guestForTokenHash: () => undefined, createRun: () => { throw new Error("unused"); }, getRun: () => undefined };
  const campaign = { campaignId: "campaign", length: 6, evaluator: { semanticsRevision: "s1", buildId: "b1" } };
  const handler = createGuestRunApiGatewayHandler({ publicOrigin: "https://example.test", port, listCampaigns: () => [campaign] });
  const config = await handler(event("GET", "/api/config"));
  assert.deepEqual(JSON.parse(config.body), { maxLeaseDurationMs: MAX_LEASE_DURATION_MS,
    maxOutstandingUnits: 10, maxOutstandingCandidates: "687194767360" });
  const campaigns = await handler(event("GET", "/api/campaigns"));
  assert.deepEqual(JSON.parse(campaigns.body), { items: [campaign] });
});

test("receipt writes require cookie-derived run ownership and reject authority fields", async () => {
  const ownToken = "q".repeat(43), foreignToken = "w".repeat(43); let calls = 0;
  const run = { runId: "run", guestId: "owner", campaignId: "c", candidateAllowance: "1", allocatedCandidates: "0", state: "created" as const,
    createdAt: "2026-01-01T00:00:00.000Z", stopCondition: { kind: "manual" as const }, expiresAt: null };
  const port: GuestRunPort = { createGuestSession: () => ({ guestId: "unused", createdAt: "2026-01-01T00:00:00.000Z" }),
    guestForTokenHash: hash => hash === createHash("sha256").update(ownToken).digest("hex") ? "owner" :
      hash === createHash("sha256").update(foreignToken).digest("hex") ? "other" : undefined,
    createRun: () => { throw new Error("unused"); }, getRun: runId => runId === "run" ? run : undefined };
  const handler = createGuestRunApiGatewayHandler({ publicOrigin: "https://example.test", port,
    receiptStore: { receive: async () => { calls++; throw new Error("must not receive"); } } });
  const path = "/api/runs/run/results", body = JSON.stringify({ ownerId: "attacker" });
  assert.equal((await handler(event("POST", path, { headers: { ...originHeaders, cookie: `p18_guest=${foreignToken}` }, body }))).statusCode, 404);
  assert.equal((await handler(event("POST", path, { headers: { ...originHeaders, cookie: `p18_guest=${ownToken}` }, body }))).statusCode, 400);
  assert.equal(calls, 0);
});

test("lifecycle routes use cookie ownership, same-origin writes, and bounded status/stop pages", async () => {
  const token = "l".repeat(43), received: any[] = [], reads: any[] = [];
  const port: GuestRunPort = { createGuestSession: () => ({ guestId: "unused", createdAt: "2026-01-01T00:00:00.000Z" }),
    guestForTokenHash: hash => hash === createHash("sha256").update(token).digest("hex") ? "owner" : undefined,
    createRun: () => { throw new Error("unused"); }, getRun: runId => runId === "run" ? run : undefined };
  const run = { runId: "run", guestId: "owner", campaignId: "c", candidateAllowance: "4", allocatedCandidates: "2", state: "stopped" as const,
    createdAt: "2026-01-01T00:00:00.000Z", stopCondition: { kind: "manual" as const }, expiresAt: null };
  const lifecyclePort = {
    runStatus: async (runId: string, ownerId: string, options: unknown) => { received.push(["status", runId, ownerId, options]);
      return { outstandingLeases: [], nextCursor: null, outstandingCandidates: "0", outstandingUnits: 0, submittedCandidates: "0" }; },
    pauseRun: async () => run,
    resumeRun: async () => ({ run, returnedCount: 0, nextCursor: null }),
    stopRun: async (runId: string, ownerId: string, limit?: number, cursor?: string) => {
      received.push(["stop", runId, ownerId, limit, cursor]); return { run, returnedCount: 2, nextCursor: "next" };
    },
  };
  const handler = createGuestRunApiGatewayHandler({ publicOrigin: "https://example.test", port, lifecyclePort,
    readPort: { listRunReceipts: async (_runId, options) => { reads.push(["receipts", options]); return { items: [], nextCursor: null }; },
      listRunEvidence: async (_runId, options) => { reads.push(["evidence", options]); return { items: [], nextCursor: null }; },
      listEvidenceWinners: async (_runId, _submissionId, options) => { reads.push(["winners", options]); return { items: [], nextCursor: null }; },
      pendingIngestionCount: async () => 0 } });
  const auth = { ...originHeaders, cookie: `p18_guest=${token}` };
  const status = await handler(event("GET", "/api/runs/run/status", { rawQueryString: "limit=4&cursor=opaque", headers: auth }));
  assert.equal(status.statusCode, 200);
  assert.deepEqual(received[0], ["status", "run", "owner", { limit: 4, cursor: "opaque" }]);
  const composed = await handler(event("GET", "/api/runs/run", { headers: auth }));
  assert.equal(composed.statusCode, 200);
  const composedBody = JSON.parse(composed.body);
  assert.deepEqual(Object.keys(composedBody).sort(), ["evidence", "nextCursor", "outstandingCandidates", "outstandingLeases", "outstandingUnits", "pendingIngestionCount", "receipts", "run", "submittedCandidates"].sort());
  assert.deepEqual(reads, [["receipts", { limit: 100, cursor: undefined }], ["evidence", { limit: 100, cursor: undefined }]]);
  assert.equal((await handler(event("GET", "/api/runs/run/evidence/submission/winners", { rawQueryString: "limit=999", headers: auth }))).statusCode, 200);
  assert.deepEqual(reads.at(-1), ["winners", { limit: 100, cursor: undefined }]);
  const stop = await handler(event("POST", "/api/runs/run/stop", { headers: auth, body: JSON.stringify({ limit: 2, cursor: "next-page" }) }));
  assert.equal(stop.statusCode, 200);
  assert.deepEqual(received.find(row => row[0] === "stop"), ["stop", "run", "owner", 2, "next-page"]);
  const crossOrigin = await handler(event("POST", "/api/runs/run/pause", { headers: { ...auth, origin: "https://attacker.test" }, body: "{}" }));
  assert.equal(crossOrigin.statusCode, 403);
  const policyField = await handler(event("POST", "/api/runs/run/pause", { headers: auth, body: JSON.stringify({ ownerId: "attacker" }) }));
  assert.equal(policyField.statusCode, 400);
  assert.equal((await handler(event("GET", "/api/runs/run/status", { headers: originHeaders }))).statusCode, 401);
});
