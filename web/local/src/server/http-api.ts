import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { type AddressInfo } from "node:net";
import { extname, relative, resolve, sep } from "node:path";
import { assignedPrefixWire, CANDIDATE_RANGE_SIZE, parseAssignedInterval, parseDecimalUint, UINT64_EXCLUSIVE_END } from "../../../../shared/domain.ts";
import type { ApplicationPort, Campaign, RunStopCondition } from "../../../../coordinator/core/contracts.ts";
import type { AccountService } from "../../../../shared/account.ts";
import { AccountLoginService, accountSessionTokenHash } from "../../../../shared/account-login.ts";
import type { ContributionService } from "../../../../shared/contribution.ts";
import type { SqliteWinnerReadStore } from "../stores/winner-read-store.ts";

const SESSION_COOKIE = "p18_guest";
const CLIENT_APP_ROUTES = new Set(["account", "device", "emulator", "generalize", "leaderboard", "live-run", "login", "run-configuration"]);

export interface LocalApiOptions {
  maxRequestBytes?: number;
  maxCandidatesPerUnit?: string;
  maxOutstandingUnitsPerRun?: number;
  maxOutstandingCandidatesPerRun?: string;
  leaseDurationMs?: number;
  leaseRenewalIntervalMs?: number;
  idFactory?: () => string;
  tokenFactory?: () => string;
  staticDirectory?: string;
  /** Exact HTTPS origin exposed by a trusted local tunnel such as ngrok. */
  publicOrigin?: string;
  campaigns?: Campaign[];
  accountAuth?: { accounts: AccountService; loginForOrigin(origin: string): AccountLoginService };
  emailAuth?: { handler(request: IncomingMessage, response: ServerResponse): Promise<void>; accountForRequest(request: IncomingMessage): Promise<string | undefined>;
    profileForRequest?(request: IncomingMessage): Promise<{ name: string; email: string } | undefined> };
  contributions?: Pick<ContributionService, "readSnapshot" | "readSnapshotMembership" | "readSnapshotWithMembership">;
  winnerReads?: Pick<SqliteWinnerReadStore, "readPublic" | "readAccount">;
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function json(response: ServerResponse, status: number, value?: unknown): void {
  response.statusCode = status;
  if (value === undefined) {
    response.end();
    return;
  }
  const body = JSON.stringify(value);
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Content-Length", Buffer.byteLength(body));
  response.end(body);
}

function setPrivateHeaders(response: ServerResponse): void {
  response.setHeader("Cache-Control", "no-store, private");
  response.setHeader("Pragma", "no-cache");
  response.setHeader("Vary", "Cookie");
  response.setHeader("X-Content-Type-Options", "nosniff");
}

function parseObject(value: unknown, required: string[], optional: string[] = []): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "JSON body must be an object");
  const object = value as Record<string, unknown>;
  for (const key of Object.keys(object)) {
    if (!required.includes(key) && !optional.includes(key)) throw new HttpError(400, `unexpected field: ${key}`);
  }
  for (const key of required) {
    if (!(key in object)) throw new HttpError(400, `missing field: ${key}`);
  }
  return object;
}

async function readJson(request: IncomingMessage, limit: number): Promise<unknown> {
  const contentLength = request.headers["content-length"];
  if (contentLength !== undefined && (!/^\d+$/.test(contentLength) || Number(contentLength) > limit)) {
    request.resume();
    throw new HttpError(413, "request body too large");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) {
      request.resume();
      throw new HttpError(413, "request body too large");
    }
    chunks.push(buffer);
  }
  if (size === 0) throw new HttpError(400, "request body is required");
  const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") throw new HttpError(415, "Content-Type must be application/json");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "malformed JSON body");
  }
}

async function requireEmptyForm(request: IncomingMessage, limit: number): Promise<void> {
  const contentLength = request.headers["content-length"];
  if (contentLength !== undefined && (!/^\d+$/.test(contentLength) || Number(contentLength) > limit)) {
    request.resume(); throw new HttpError(413, "request body too large");
  }
  const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/x-www-form-urlencoded") throw new HttpError(415, "Content-Type must be application/x-www-form-urlencoded");
  let size = 0;
  for await (const chunk of request) {
    size += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
    if (size > limit) { request.resume(); throw new HttpError(413, "request body too large"); }
  }
  if (size !== 0) throw new HttpError(400, "account sign-in form must be empty");
}

function requestHostUrl(request: IncomingMessage, listeningPort: number, publicOrigin?: string): URL {
  const host = request.headers.host;
  if (!host) throw new HttpError(400, "Host header is required");
  let hostUrl: URL;
  try { hostUrl = new URL(`http://${host}`); } catch { throw new HttpError(400, "invalid Host header"); }
  const hostname = hostUrl.hostname.toLowerCase();
  const hostPort = Number(hostUrl.port || "80");
  const acceptedPorts = listeningPort === 8000 ? new Set([8000, 5174]) : new Set([listeningPort]);
  if (publicOrigin) {
    const configured = new URL(publicOrigin);
    if (hostname === configured.hostname.toLowerCase() && hostUrl.host.toLowerCase() === configured.host.toLowerCase() &&
        request.headers["x-forwarded-proto"] === "https") return configured;
  }
  if (!new Set(["127.0.0.1", "localhost"]).has(hostname) || !acceptedPorts.has(hostPort)) {
    throw new HttpError(403, "local API accepts loopback Host headers only");
  }
  return hostUrl;
}

function enforceSameOrigin(request: IncomingMessage, listeningPort: number, publicOrigin?: string): void {
  const hostUrl = requestHostUrl(request, listeningPort, publicOrigin);
  const origin = request.headers.origin;
  if (!origin) throw new HttpError(403, "Origin header is required for writes");
  let originUrl: URL;
  try { originUrl = new URL(origin); } catch { throw new HttpError(403, "invalid Origin header"); }
  if (originUrl.origin !== origin || originUrl.origin !== hostUrl.origin ||
      (hostUrl.protocol === "https:" ? originUrl.protocol !== "https:" : originUrl.protocol !== "http:")) {
    throw new HttpError(403, "cross-origin writes are not allowed");
  }
}

function cookieToken(request: IncomingMessage, cookieName = SESSION_COOKIE): string | undefined {
  const cookies = request.headers.cookie?.split(";") ?? [];
  for (const cookie of cookies) {
    const separator = cookie.indexOf("=");
    if (separator < 0 || cookie.slice(0, separator).trim() !== cookieName) continue;
    const token = cookie.slice(separator + 1).trim();
    return token.length > 0 ? token : undefined;
  }
  return undefined;
}

function decodePathId(value: string): string {
  try { return decodeURIComponent(value); } catch { throw new HttpError(400, "invalid path encoding"); }
}

async function serveStatic(directory: string, pathname: string, response: ServerResponse): Promise<boolean> {
  let decoded: string;
  try { decoded = decodeURIComponent(pathname); } catch { throw new HttpError(400, "invalid path encoding"); }
  const normalized = decoded.replace(/^\/+/, "") || "index.html";
  const routePath = normalized.replace(/\/+$/, "");
  const assetPath = CLIENT_APP_ROUTES.has(routePath) ? "index.html" : normalized;
  const publicAssets = new Set([
    "index.html", "app.js", "app.css", "brand-mark.svg", "ui.js", "candidate-range.js", "canonical-result.js", "local-time-resolver.js", "solve-config.js", "run-schedule.js", "upload-queue.js", "lease-renewal-controller.js", "assigned-unit-backend.js", "cpu-worker-pool.js", "evaluator-worker.js",
    "wasm-completion-pool.js", "wasm-completion-worker.js", "solver.wgsl", "solver-search.wgsl", "machine.wasm", "machine.js",
  ]);
  if (assetPath.startsWith("wasm/")) {
    if (!/^wasm\/machine\.(?:js|wasm)$/.test(assetPath)) throw new HttpError(404, "file not found");
  } else if (!publicAssets.has(assetPath)) throw new HttpError(404, "file not found");
  const root = resolve(directory);
  const target = resolve(root, assetPath);
  const pathFromRoot = relative(root, target);
  if (pathFromRoot === ".." || pathFromRoot.startsWith(`..${sep}`) || resolve(root, pathFromRoot) !== target) {
    throw new HttpError(404, "file not found");
  }
  let body: Buffer;
  try { body = await readFile(target); } catch { return false; }
  const contentTypes: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".wasm": "application/wasm",
    ".wgsl": "text/plain; charset=utf-8",
    ".svg": "image/svg+xml",
  };
  response.statusCode = 200;
  response.setHeader("Content-Type", contentTypes[extname(target)] ?? "application/octet-stream");
  response.setHeader("Content-Length", body.byteLength);
  response.end(body);
  return true;
}

/** Create the local HTTPS-terminator-ready API handler; callers bind loopback only. */
export function createLocalApiServer(
  service: ApplicationPort & { listCampaigns?: () => Campaign[] | Promise<Campaign[]> },
  options: LocalApiOptions = {},
): Server {
  const maxRequestBytes = options.maxRequestBytes ?? 16 * 1024;
  const maxUnitSize = parseDecimalUint(options.maxCandidatesPerUnit ?? CANDIDATE_RANGE_SIZE.toString(), "maxCandidatesPerUnit", UINT64_EXCLUSIVE_END);
  if (maxUnitSize !== CANDIDATE_RANGE_SIZE) throw new RangeError("maxCandidatesPerUnit must equal one full length-16 candidate range");
  const leaseDurationMs = options.leaseDurationMs ?? 120_000;
  const maxOutstandingUnits = options.maxOutstandingUnitsPerRun ?? 10;
  const maxOutstandingCandidates = parseDecimalUint(options.maxOutstandingCandidatesPerRun ?? "687194767360",
    "maxOutstandingCandidatesPerRun", UINT64_EXCLUSIVE_END);
  const leaseRenewalIntervalMs = options.leaseRenewalIntervalMs ?? Math.max(100, Math.floor(leaseDurationMs / 3));
  if (!Number.isSafeInteger(maxRequestBytes) || maxRequestBytes <= 0) throw new RangeError("maxRequestBytes must be a positive safe integer");
  if (!Number.isSafeInteger(leaseDurationMs) || leaseDurationMs <= 0) throw new RangeError("leaseDurationMs must be a positive safe integer");
  if (!Number.isSafeInteger(maxOutstandingUnits) || maxOutstandingUnits <= 0) throw new RangeError("maxOutstandingUnitsPerRun must be a positive safe integer");
  if (maxOutstandingCandidates === 0n) throw new RangeError("maxOutstandingCandidatesPerRun must be positive");
  if (!Number.isSafeInteger(leaseRenewalIntervalMs) || leaseRenewalIntervalMs <= 0 || leaseRenewalIntervalMs >= leaseDurationMs) {
    throw new RangeError("leaseRenewalIntervalMs must be positive and shorter than leaseDurationMs");
  }
  const idFactory = options.idFactory ?? randomUUID;
  const tokenFactory = options.tokenFactory ?? (() => randomBytes(32).toString("base64url"));

  return createServer((request, response) => {
    setPrivateHeaders(response);
    void (async () => {
      try {
        const method = request.method ?? "";
        const path = new URL(request.url ?? "/", "http://localhost").pathname;
        const address = response.socket.address();
        if (typeof address === "string" || !address) throw new HttpError(500, "server is not listening on TCP");
        const port = (address as AddressInfo).port;
        const requestOrigin = requestHostUrl(request, port, options.publicOrigin);
        if (path.startsWith("/api/auth/")) {
          if (!options.emailAuth) throw new HttpError(503, "email sign-in is disabled in this runtime profile");
          await options.emailAuth.handler(request, response);
          return;
        }
        const requestUrl = new URL(request.url ?? "/", requestOrigin);
        const routePath = requestUrl.pathname;

        if (method === "POST") enforceSameOrigin(request, port, options.publicOrigin);

        if (method === "POST" && path === "/api/guest-session") {
          parseObject(await readJson(request, maxRequestBytes), []);
          const token = tokenFactory();
          if (!/^[A-Za-z0-9_-]{32,}$/.test(token)) throw new Error("tokenFactory must return a base64url token of at least 32 characters");
          const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
          const guest = await service.createGuestSession(tokenHash, idFactory());
          // Lax allows the top-level OAuth GET callback to carry the initiating guest session.
          response.setHeader("Set-Cookie", `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/`);
          json(response, 201, { guestSession: { createdAt: guest.createdAt } });
          return;
        }

        const accountStart = /^\/api\/account\/(google|github)\/start$/.exec(path);
        if (method === "POST" && accountStart) {
          if (!options.accountAuth) throw new HttpError(503, "account sign-in is not configured");
          try {
            const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
            if (contentType === "application/x-www-form-urlencoded") await requireEmptyForm(request, maxRequestBytes);
            else parseObject(await readJson(request, maxRequestBytes), []);
            const guest = await localGuestBinding(request, service);
            const authorizationUrl = await options.accountAuth.loginForOrigin(requestOrigin.origin).begin(accountStart[1] as "google" | "github", guest);
            response.statusCode = 303; response.setHeader("Location", authorizationUrl.toString()); response.end(); return;
          } catch (error) {
            if (error instanceof HttpError || error instanceof TypeError || error instanceof RangeError) throw error;
            throw new HttpError(503, "account sign-in is temporarily unavailable");
          }
        }
        const accountCallback = /^\/api\/account\/callback\/(google|github)$/.exec(path);
        if (method === "GET" && accountCallback) {
          if (!options.accountAuth) throw new HttpError(503, "account sign-in is not configured");
          const callbackUrl = new URL(request.url ?? path, requestOrigin);
          const guest = await localGuestBinding(request, service);
          try {
            const login = options.accountAuth.loginForOrigin(callbackUrl.origin);
            const result = await login.callback(accountCallback[1] as "google" | "github", callbackUrl, guest);
            const tokenHash = accountSessionTokenHash(result.sessionToken);
            if (await options.accountAuth.accounts.accountForSession(tokenHash) !== result.accountId) throw new Error("new account session did not persist");
            response.statusCode = 303;
            response.setHeader("Location", "/");
            response.setHeader("Set-Cookie", `p18_account=${result.sessionToken}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000`);
            response.end(); return;
          } catch (error) {
            if (error instanceof TypeError || error instanceof RangeError) throw new HttpError(400, "account sign-in could not be completed");
            throw new HttpError(503, "account sign-in could not be completed");
          }
        }
        if (method === "POST" && path === "/api/account/logout") {
          const accountToken = cookieToken(request, "p18_account");
          if (accountToken && options.accountAuth) await options.accountAuth.accounts.revokeSession(accountSessionTokenHash(accountToken)).catch(() => false);
          response.setHeader("Set-Cookie", "p18_account=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
          json(response, 204); return;
        }
        if (method === "GET" && routePath === "/api/account/session") {
          const accountToken = cookieToken(request, "p18_account");
          const legacyAccount = accountToken && options.accountAuth
            ? await options.accountAuth.accounts.accountForSession(accountSessionTokenHash(accountToken)) : undefined;
          const emailAccount = options.emailAuth ? await options.emailAuth.accountForRequest(request) : undefined;
          const authenticated = !!(legacyAccount ?? emailAccount);
          const user = emailAccount && options.emailAuth?.profileForRequest
            ? await options.emailAuth.profileForRequest(request) : undefined;
          json(response, authenticated ? 200 : 401, { authenticated, ...(user ? { user } : {}),
            ...(options.emailAuth ? { emailAuthEnabled: true } : {}) });
          return;
        }

        if (method === "GET" && path === "/api/leaderboard/contributions") {
          if (!options.contributions) throw new HttpError(503, "contribution snapshot is unavailable");
          const rawLimit = requestUrl.searchParams.get("limit");
          let limit = 100;
          if (rawLimit !== null) {
            if (!/^[1-9][0-9]*$/.test(rawLimit)) throw new HttpError(400, "limit must be an integer from 1 through 500");
            limit = Math.min(Number(rawLimit), 500);
          }
          try {
            json(response, 200, await options.contributions.readSnapshot(limit) ?? { refreshedAtMs: 0, rows: [] });
          } catch {
            throw new HttpError(503, "contribution snapshot is temporarily unavailable");
          }
          return;
        }

        if (method === "GET" && path === "/api/leaderboard/winners") {
          if (!options.contributions || !options.winnerReads) throw new HttpError(503, "validated winner examples are unavailable");
          const rawLimit = requestUrl.searchParams.get("limit");
          let limit = 20;
          if (rawLimit !== null) {
            if (!/^[1-9][0-9]*$/.test(rawLimit)) throw new HttpError(400, "limit must be an integer from 1 through 20");
            limit = Math.min(Number(rawLimit), 20);
          }
          try {
            const projection = options.contributions.readSnapshotWithMembership?.(20);
            const snapshot = projection?.snapshot ?? await options.contributions.readSnapshot(20);
            const memberships = projection?.memberships ?? options.contributions.readSnapshotMembership?.(20) ?? [];
            json(response, 200, { refreshedAtMs: snapshot?.refreshedAtMs ?? 0,
              rows: snapshot && memberships.length ? options.winnerReads.readPublic(memberships, limit) : [] });
          } catch {
            throw new HttpError(503, "validated winner examples are temporarily unavailable");
          }
          return;
        }

        if (method === "GET" && routePath === "/api/account/winners") {
          if (!options.accountAuth || !options.winnerReads) throw new HttpError(503, "personal winners are unavailable");
          const accountToken = cookieToken(request, "p18_account");
          const accountId = (accountToken
            ? await options.accountAuth.accounts.accountForSession(accountSessionTokenHash(accountToken))
            : undefined) ?? (options.emailAuth ? await options.emailAuth.accountForRequest(request) : undefined);
          if (!accountId) throw new HttpError(401, "account sign-in required");
          try { json(response, 200, { rows: options.winnerReads.readAccount(accountId, 16) }); }
          catch { throw new HttpError(503, "personal winners are temporarily unavailable"); }
          return;
        }

        if (method === "GET" && path === "/api/config") {
          json(response, 200, { leaseDurationMs, leaseRenewalIntervalMs, maxOutstandingUnits,
            maxOutstandingCandidates: maxOutstandingCandidates.toString() });
          return;
        }

        if (method === "GET" && path === "/api/campaigns") {
          json(response, 200, { items: options.campaigns ?? (service.listCampaigns ? await service.listCampaigns() : []) });
          return;
        }

        if (method === "GET" && options.staticDirectory && !routePath.startsWith("/api/")) {
          if (await serveStatic(options.staticDirectory, routePath, response)) return;
          throw new HttpError(404, "file not found");
        }

        const token = cookieToken(request);
        const guestId = token ? await service.guestForTokenHash(createHash("sha256").update(token, "utf8").digest("hex")) : undefined;
        if (!guestId) throw new HttpError(401, "guest session required");
        const accountToken = cookieToken(request, "p18_account");
        const accountId = accountToken && options.accountAuth
          ? await options.accountAuth.accounts.accountForSession(accountSessionTokenHash(accountToken)) : undefined;
        const resolvedAccountId = accountId ?? (options.emailAuth ? await options.emailAuth.accountForRequest(request) : undefined);
        let reservationOwnerId = resolvedAccountId ?? guestId;
        if (options.accountAuth) {
          if (!resolvedAccountId) throw new HttpError(401, "account sign-in required");
          if (!await options.accountAuth.accounts.canReadGuestHistory({ kind: "account", accountId: resolvedAccountId }, guestId))
            throw new HttpError(403, "guest session is not linked to the signed-in account");
          reservationOwnerId = resolvedAccountId;
        }

        if (method === "POST" && path === "/api/runs") {
          const body = parseObject(await readJson(request, maxRequestBytes), ["campaignId"], ["candidateAllowance", "stopCondition"]);
          if (typeof body.campaignId !== "string" ||
              (body.candidateAllowance !== undefined && typeof body.candidateAllowance !== "string")) {
            throw new HttpError(400, "campaignId must be a string and candidateAllowance must be an optional string");
          }
          if (options.campaigns && !options.campaigns.some(campaign => campaign.campaignId === body.campaignId)) {
            throw new HttpError(400, "campaignId is not provisioned by this runtime");
          }
          let stopCondition: RunStopCondition | undefined;
          if (body.stopCondition !== undefined) {
            const value = body.stopCondition;
            if (value === null || typeof value !== "object" || Array.isArray(value) || typeof (value as { kind?: unknown }).kind !== "string") {
              throw new HttpError(400, "stopCondition must be a tagged object");
            }
            const kind = (value as { kind: string }).kind;
            if (kind === "manual" || kind === "count") {
              parseObject(value, ["kind"]);
              stopCondition = { kind };
            } else if (kind === "duration") {
              const config = parseObject(value, ["kind", "durationMs"]);
              if (typeof config.durationMs !== "number") throw new HttpError(400, "durationMs must be a number");
              stopCondition = { kind, durationMs: config.durationMs };
            } else if (kind === "deadline") {
              const config = parseObject(value, ["kind", "deadlineAt"]);
              if (typeof config.deadlineAt !== "string") throw new HttpError(400, "deadlineAt must be a string");
              stopCondition = { kind, deadlineAt: config.deadlineAt };
            } else throw new HttpError(400, "stopCondition.kind must be manual, count, duration, or deadline");
          }
          const run = await service.createRun({
            runId: idFactory(), guestId, campaignId: body.campaignId, candidateAllowance: body.candidateAllowance, stopCondition,
          });
          json(response, 201, { run });
          return;
        }

        const winnerRoute = /^\/api\/runs\/([^/]+)\/evidence\/([^/]+)\/winners$/.exec(path);
        if (method === "GET" && winnerRoute) {
          const runId = decodePathId(winnerRoute[1]!), submissionId = decodePathId(winnerRoute[2]!);
          const run = await service.getRun(runId);
          if (!run || run.guestId !== guestId) throw new HttpError(404, "run not found");
          const rawLimit = requestUrl.searchParams.get("limit");
          const limit = rawLimit === null ? undefined : Number(rawLimit);
          json(response, 200, await service.listEvidenceWinners(runId, submissionId, { limit, cursor: requestUrl.searchParams.get("cursor") ?? undefined }));
          return;
        }
        const runRoute = /^\/api\/runs\/([^/]+)(?:\/(lease|renew|results|pause|resume|stop))?$/.exec(path);
        if (!runRoute) throw new HttpError(404, "route not found");
        const runId = decodePathId(runRoute[1]!);
        const run = await service.getRun(runId);
        if (!run) throw new HttpError(404, "run not found");
        if (run.guestId !== guestId) throw new HttpError(404, "run not found");
        const action = runRoute[2];

        if (method === "GET" && !action) {
          const [status, receipts, evidence, pendingIngestionCount] = await Promise.all([
            service.runStatus(runId, { limit: requestUrl.searchParams.has("limit") ? Number(requestUrl.searchParams.get("limit")) : undefined,
              cursor: requestUrl.searchParams.get("cursor") ?? undefined }),
            service.listRunReceipts(runId, { limit: requestUrl.searchParams.has("receiptLimit") ? Number(requestUrl.searchParams.get("receiptLimit")) : undefined,
              cursor: requestUrl.searchParams.get("receiptCursor") ?? undefined }),
            service.listRunEvidence(runId, { limit: requestUrl.searchParams.has("evidenceLimit") ? Number(requestUrl.searchParams.get("evidenceLimit")) : undefined,
              cursor: requestUrl.searchParams.get("evidenceCursor") ?? undefined }),
            service.pendingIngestionCount(runId),
          ]);
          json(response, 200, { run, ...status, receipts, evidence, pendingIngestionCount });
          return;
        }

        if (method === "POST" && (action === "pause" || action === "resume" || action === "stop")) {
          parseObject(await readJson(request, maxRequestBytes), []);
          const updated = action === "pause" ? await service.pauseRun(runId)
            : action === "resume" ? await service.resumeRun(runId) : await service.stopRun(runId);
          json(response, 200, { run: updated });
          return;
        }

        if (method === "POST" && action === "lease") {
          const body = parseObject(await readJson(request, maxRequestBytes), ["requestedRanges"]);
          const requestId = request.headers["idempotency-key"];
          if (typeof requestId !== "string" || requestId.length === 0) throw new HttpError(400, "Idempotency-Key header is required");
          if (typeof body.requestedRanges !== "number" || !Number.isSafeInteger(body.requestedRanges) || body.requestedRanges < 1 || body.requestedRanges > 10)
            throw new HttpError(400, "requestedRanges must be an integer between 1 and 10");
          const outcome = await service.leaseOutcome({
            runId,
            requestId,
            requestedRanges: body.requestedRanges,
            requestedCandidates: CANDIDATE_RANGE_SIZE.toString(),
            leaseDurationMs,
            reservationOwnerId,
            maxOutstandingUnits,
            maxOutstandingCandidates: maxOutstandingCandidates.toString(),
          });
          if (outcome.status === "leased") {
            const { assignment, ...batch } = outcome;
            json(response, 200, { ...batch, assignments: (outcome.assignments ?? [assignment]).map(assignedPrefixWire) });
          } else json(response, 200, outcome);
          return;
        }

        if (method === "POST" && action === "renew") {
          const body = parseObject(await readJson(request, maxRequestBytes), ["requestId", "assignment"]);
          if (typeof body.requestId !== "string") throw new HttpError(400, "requestId must be a string");
          const assignment = parseAssignedInterval(body.assignment);
          if (assignment.runId !== runId) throw new HttpError(409, "renewal does not belong to this run");
          const outcome = await service.renewLease({ runId, requestId: body.requestId, assignment, leaseDurationMs });
          json(response, 200, outcome.status === "renewed" ? { ...outcome, assignment: assignedPrefixWire(outcome.assignment) } : outcome);
          return;
        }

        if (method === "POST" && action === "results") {
          const body = parseObject(await readJson(request, maxRequestBytes), ["submissionId", "assignment", "result", "contentHash"]);
          if (typeof body.submissionId !== "string" || typeof body.contentHash !== "string") {
            throw new HttpError(400, "submissionId and contentHash must be strings");
          }
          const assignment = parseAssignedInterval(body.assignment);
          if (assignment.runId !== runId) throw new HttpError(409, "submission does not belong to this run");
          const receipt = await service.submit({
            submissionId: body.submissionId,
            assignment,
            result: body.result,
            contentHash: body.contentHash,
          });
          json(response, 202, { receipt });
          return;
        }

        throw new HttpError(404, "route not found");
      } catch (error) {
        if (response.headersSent) {
          response.destroy(error instanceof Error ? error : undefined);
          return;
        }
        if (error instanceof HttpError) {
          json(response, error.status, { error: error.message });
        } else if (error instanceof TypeError || error instanceof RangeError || error instanceof SyntaxError) {
          json(response, 400, { error: error.message });
        } else {
          json(response, 500, { error: "internal server error" });
        }
      }
    })();
  });
}

async function localGuestBinding(request: IncomingMessage, service: ApplicationPort): Promise<{ guestId: string | null; guestSessionTokenHash: string | null }> {
  const token = cookieToken(request);
  if (!token) return { guestId: null, guestSessionTokenHash: null };
  const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
  const guestId = await service.guestForTokenHash(tokenHash);
  return guestId ? { guestId, guestSessionTokenHash: tokenHash } : { guestId: null, guestSessionTokenHash: null };
}

/** Bind the local service to IPv4 loopback only. */
export function listenLocalApi(server: Server, port = 0): Promise<AddressInfo> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", onError);
      const address = server.address();
      if (!address || typeof address === "string") reject(new Error("server did not bind a TCP address"));
      else resolve(address as AddressInfo);
    });
  });
}
