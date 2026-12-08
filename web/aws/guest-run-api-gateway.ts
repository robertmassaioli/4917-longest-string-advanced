import { createHash, randomBytes, randomUUID } from "node:crypto";
import { assignedPrefixWire, candidateSpaceSize, parseAssignedInterval, parseDecimalUint } from "../../shared/domain.ts";
import type { Campaign, CreateRunInput, LeaseRenewalRequest, RunStopCondition } from "../../coordinator/core/contracts.ts";
import type { GuestRunPort } from "../../coordinator/core/guest-run-port.ts";
import type { LeaseRequest } from "../../coordinator/core/contracts.ts";
import type { GuestLeasePort } from "../../coordinator/core/guest-lease-port.ts";
import type { GuestRunLifecyclePort } from "../../coordinator/core/guest-run-lifecycle-port.ts";
import type { ReceiptStore } from "../../coordinator/core/receipt-store.ts";
import type { EvidenceWinnerPage, RunEvidencePage, RunListOptions, RunReceiptPage } from "../../coordinator/core/contracts.ts";
import { canonicalReceiptCommand } from "./dynamo-receipt-store.ts";
import type { AccountService, AccountProvider } from "../../shared/account.ts";
import { accountSessionTokenHash, AccountLoginService } from "../../shared/account-login.ts";
import type { ContributionService } from "../../shared/contribution.ts";

export interface GuestRunGatewayEvent {
  body?: string | null;
  isBase64Encoded?: boolean;
  rawPath?: string;
  path?: string;
  httpMethod?: string;
  headers?: Record<string, string | undefined>;
  cookies?: string[];
  rawQueryString?: string;
  requestContext?: { domainName?: string; http?: { method?: string; path?: string; protocol?: string } };
}
export interface GuestRunGatewayOptions {
  port: GuestRunPort;
  leasePort?: GuestLeasePort;
  lifecyclePort?: GuestRunLifecyclePort;
  cookieName?: string;
  maxBodyBytes?: number;
  tokenFactory?: () => string;
  idFactory?: () => string;
  /** Exact externally visible origin, e.g. https://volunteer.example. */
  publicOrigin: string;
  leasePolicy?: { leaseDurationMs?: number; leaseRenewalIntervalMs?: number; maxCandidatesPerUnit?: string; maxOutstandingUnits?: number; maxOutstandingCandidates?: string };
  receiptStore?: ReceiptStore;
  listCampaigns?: () => Campaign[] | Promise<Campaign[]>;
  readPort?: {
    listRunReceipts(runId: string, options?: RunListOptions): Promise<RunReceiptPage> | RunReceiptPage;
    listRunEvidence(runId: string, options?: RunListOptions): Promise<RunEvidencePage> | RunEvidencePage;
    listEvidenceWinners(runId: string, submissionId: string, options?: RunListOptions): Promise<EvidenceWinnerPage> | EvidenceWinnerPage;
    pendingIngestionCount(runId: string): Promise<number> | number;
  };
  accountAuth?: { login: AccountLoginService; accounts: AccountService; guestForTokenHash(tokenHash: string): Promise<string | undefined> | string | undefined;
    cookieName?: string; };
  emailAuth?: { handler(request: Request): Promise<Response>; accountForRequest(request: Request): Promise<string | undefined>;
    profileForRequest?(request: Request): Promise<{ name: string; email: string } | undefined> };
  contributions?: Pick<ContributionService, "readSnapshot">;
}

const TOKEN_COOKIE = "p18_guest";
const ACCOUNT_COOKIE = "p18_account";
function reply(statusCode: number, body: unknown, headers: Record<string, string> = {}) {
  return { statusCode, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store, private", ...headers },
    body: body === null ? "" : JSON.stringify(body) };
}
function headers(event: GuestRunGatewayEvent): Record<string, string> {
  return Object.fromEntries(Object.entries(event.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value ?? ""]));
}
function methodOf(event: GuestRunGatewayEvent): string { return event.requestContext?.http?.method ?? event.httpMethod ?? ""; }
function pathOf(event: GuestRunGatewayEvent): string { return event.rawPath ?? event.path ?? event.requestContext?.http?.path ?? ""; }
function boundedPageLimit(raw: string | null): number {
  if (raw === null) return 100;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError("page limit must be a positive safe integer");
  return Math.min(value, 100);
}
function boundedContributionLimit(raw: string | null): number {
  if (raw === null) return 100;
  if (!/^[1-9][0-9]*$/.test(raw)) throw new RangeError("contribution limit must be a positive integer");
  return Math.min(Number(raw), 500);
}
function parseObject(event: GuestRunGatewayEvent, maxBodyBytes: number): Record<string, unknown> {
  const raw = event.body ?? "";
  const bytes = event.isBase64Encoded ? Buffer.from(raw, "base64") : Buffer.from(raw, "utf8");
  if (bytes.byteLength > maxBodyBytes) throw new RangeError("request body too large");
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")); } catch { throw new TypeError("request body must be JSON"); }
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError("request body must be an object");
  return value as Record<string, unknown>;
}
function parseRunBody(event: GuestRunGatewayEvent, maxBodyBytes: number): Pick<CreateRunInput, "campaignId" | "candidateAllowance" | "stopCondition"> {
  const body = parseObject(event, maxBodyBytes);
  const allowed = new Set(["campaignId", "candidateAllowance", "stopCondition"]);
  for (const key of Object.keys(body)) if (!allowed.has(key)) throw new TypeError(`request body has unknown field ${key}`);
  if (typeof body.campaignId !== "string" || body.campaignId.length === 0) throw new TypeError("campaignId must be a non-empty string");
  if (body.candidateAllowance !== undefined && typeof body.candidateAllowance !== "string") throw new TypeError("candidateAllowance must be an optional string");
  let stopCondition: RunStopCondition | undefined;
  if (body.stopCondition !== undefined) {
    if (!body.stopCondition || typeof body.stopCondition !== "object" || Array.isArray(body.stopCondition)) throw new TypeError("stopCondition must be a tagged object");
    const value = body.stopCondition as Record<string, unknown>;
    if (typeof value.kind !== "string") throw new TypeError("stopCondition.kind must be a string");
    const allowedStopFields = value.kind === "duration" ? ["kind", "durationMs"] : value.kind === "deadline" ? ["kind", "deadlineAt"] : ["kind"];
    for (const key of Object.keys(value)) if (!allowedStopFields.includes(key)) throw new TypeError(`stopCondition has unknown field ${key}`);
    if (value.kind === "manual" || value.kind === "count") stopCondition = { kind: value.kind };
    else if (value.kind === "duration" && typeof value.durationMs === "number") {
      if (!Number.isSafeInteger(value.durationMs) || value.durationMs <= 0) throw new RangeError("durationMs must be a positive safe integer");
      stopCondition = { kind: value.kind, durationMs: value.durationMs };
    }
    else if (value.kind === "deadline" && typeof value.deadlineAt === "string") stopCondition = { kind: value.kind, deadlineAt: value.deadlineAt };
    else throw new TypeError("stopCondition.kind must be manual, count, duration, or deadline with its required value");
  }
  if (body.candidateAllowance !== undefined) {
    if (parseDecimalUint(body.candidateAllowance, "candidateAllowance", candidateSpaceSize(16)) === 0n)
      throw new RangeError("candidateAllowance must be positive");
  }
  return { campaignId: body.campaignId, candidateAllowance: body.candidateAllowance as string | undefined, stopCondition };
}
function parseLeaseBody(event: GuestRunGatewayEvent, maxBodyBytes: number, runId: string, policy: Required<NonNullable<GuestRunGatewayOptions["leasePolicy"]>>): LeaseRequest {
  const body = parseObject(event, maxBodyBytes);
  const allowed = new Set(["requestId", "requestedCandidates"]);
  for (const key of Object.keys(body)) if (!allowed.has(key)) throw new TypeError(`request body has unknown field ${key}`);
  if (typeof body.requestId !== "string" || body.requestId.length === 0) throw new TypeError("requestId must be a non-empty string");
  const requested = body.requestedCandidates === undefined ? policy.maxCandidatesPerUnit : body.requestedCandidates;
  if (typeof requested !== "string") throw new TypeError("requestedCandidates must be a decimal string");
  const count = parseDecimalUint(requested, "requestedCandidates");
  if (count === 0n) throw new RangeError("requestedCandidates must be positive");
  const bounded = count < BigInt(policy.maxCandidatesPerUnit) ? count.toString() : policy.maxCandidatesPerUnit;
  return { runId, requestId: body.requestId, requestedCandidates: bounded, leaseDurationMs: policy.leaseDurationMs,
    maxOutstandingUnits: policy.maxOutstandingUnits, maxOutstandingCandidates: policy.maxOutstandingCandidates };
}
type CookieAuthEvent = Pick<GuestRunGatewayEvent, "headers" | "cookies">;
function cookieToken(event: CookieAuthEvent, cookieName: string): string | undefined {
  const raw = headers(event).cookie;
  const cookieHeaders = [...(raw ? raw.split(";") : []), ...(event.cookies ?? [])];
  const matches = cookieHeaders.map(part => part.trim()).filter(part => part.startsWith(`${cookieName}=`));
  const unique = [...new Set(matches)];
  if (unique.length !== 1) return undefined;
  const token = unique[0].slice(cookieName.length + 1);
  return /^[A-Za-z0-9_-]{32,128}$/.test(token) ? token : undefined;
}

/** Cookie auth adapter reusable by the receipt endpoint's injected authorize callback. */
export function createGuestCookieAuthorizer(port: Pick<GuestRunPort, "guestForTokenHash">, cookieName = TOKEN_COOKIE) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(cookieName)) throw new TypeError("cookieName is invalid");
  return async (event: CookieAuthEvent): Promise<{ ownerId: string } | null> => {
    const token = cookieToken(event, cookieName);
    if (!token) return null;
    const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
    const guestId = await port.guestForTokenHash(tokenHash);
    return guestId ? { ownerId: guestId } : null;
  };
}

function sameOrigin(event: GuestRunGatewayEvent, publicOrigin: string): boolean {
  const requestHeaders = headers(event);
  if (requestHeaders["sec-fetch-site"] === "cross-site") return false;
  const origin = requestHeaders.origin;
  if (!origin) return false;
  try { const parsed = new URL(origin); return parsed.origin === origin && parsed.origin === publicOrigin; }
  catch { return false; }
}
function emailRequest(event: GuestRunGatewayEvent, publicOrigin: string): Request {
  const requestHeaders = headers(event);
  const path = pathOf(event);
  const query = event.rawQueryString ? `?${event.rawQueryString}` : "";
  if (event.cookies?.length && !requestHeaders.cookie) requestHeaders.cookie = event.cookies.join("; ");
  const method = methodOf(event).toUpperCase();
  const body = event.body === undefined || event.body === null ? undefined : event.isBase64Encoded
    ? Buffer.from(event.body, "base64") : event.body;
  return new Request(`${publicOrigin}${path}${query}`, { method, headers: requestHeaders,
    ...(body !== undefined && method !== "GET" && method !== "HEAD" ? { body } : {}) });
}
function eventOrigin(event: GuestRunGatewayEvent): string | undefined {
  const requestHeaders = headers(event);
  const host = event.requestContext?.domainName ?? requestHeaders.host;
  const protocol = requestHeaders["x-forwarded-proto"]?.split(",", 1)[0]?.trim() ??
    (event.requestContext?.http?.protocol?.toLowerCase().startsWith("https") ? "https" : "http");
  if (!host || !["http", "https"].includes(protocol)) return undefined;
  try { return new URL(`${protocol}://${host}`).origin; } catch { return undefined; }
}
/** Thin API Gateway handler for guest sessions and inert run create/read operations. */
export function createGuestRunApiGatewayHandler(options: GuestRunGatewayOptions) {
  const cookieName = options.cookieName ?? TOKEN_COOKIE;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(cookieName)) throw new TypeError("cookieName is invalid");
  const maxBodyBytes = options.maxBodyBytes ?? 16 * 1024;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) throw new RangeError("maxBodyBytes must be positive");
  const tokenFactory = options.tokenFactory ?? (() => randomBytes(32).toString("base64url"));
  const idFactory = options.idFactory ?? randomUUID;
  let publicOrigin: string;
  try {
    const parsed = new URL(options.publicOrigin);
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) throw new TypeError();
    publicOrigin = parsed.origin;
  } catch { throw new TypeError("publicOrigin must be an absolute origin without path, query, or credentials"); }
  if (!/^https:\/\//.test(publicOrigin)) throw new TypeError("publicOrigin must use HTTPS");
  const leasePolicy = { leaseDurationMs: options.leasePolicy?.leaseDurationMs ?? 120_000,
    maxCandidatesPerUnit: options.leasePolicy?.maxCandidatesPerUnit ?? "68719476736",
    maxOutstandingUnits: options.leasePolicy?.maxOutstandingUnits ?? 2,
    maxOutstandingCandidates: options.leasePolicy?.maxOutstandingCandidates ?? "137438953472" };
  if (!Number.isSafeInteger(leasePolicy.leaseDurationMs) || leasePolicy.leaseDurationMs < 1 ||
      !Number.isSafeInteger(leasePolicy.maxOutstandingUnits) || leasePolicy.maxOutstandingUnits < 1) throw new RangeError("invalid server lease policy");
  parseDecimalUint(leasePolicy.maxCandidatesPerUnit, "maxCandidatesPerUnit");
  parseDecimalUint(leasePolicy.maxOutstandingCandidates, "maxOutstandingCandidates");
  if (BigInt(leasePolicy.maxCandidatesPerUnit) < 1n || BigInt(leasePolicy.maxOutstandingCandidates) < 1n)
    throw new RangeError("lease reservation limits must be positive");
  const leaseRenewalIntervalMs = options.leasePolicy?.leaseRenewalIntervalMs ?? Math.max(100, Math.floor(leasePolicy.leaseDurationMs / 3));
  if (!Number.isSafeInteger(leaseRenewalIntervalMs) || leaseRenewalIntervalMs < 1 || leaseRenewalIntervalMs >= leasePolicy.leaseDurationMs)
    throw new RangeError("leaseRenewalIntervalMs must be positive and shorter than leaseDurationMs");
  const authorize = createGuestCookieAuthorizer(options.port, cookieName);
  const accountCookieName = options.accountAuth?.cookieName ?? ACCOUNT_COOKIE;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(accountCookieName)) throw new TypeError("account cookieName is invalid");
  return async (event: GuestRunGatewayEvent) => {
    const method = methodOf(event), path = pathOf(event);
    if (path.startsWith("/api/auth/")) {
      if (!options.emailAuth) return reply(503, { error: "email sign-in is not configured" });
      try {
        const request = emailRequest(event, publicOrigin);
        const response = await options.emailAuth.handler(request);
        const responseHeaders: Record<string, string> = {};
        response.headers.forEach((value, key) => { if (key.toLowerCase() !== "set-cookie") responseHeaders[key] = value; });
        const cookies = response.headers.getSetCookie();
        const body = method === "HEAD" ? "" : await response.text();
        return { statusCode: response.status, headers: responseHeaders, ...(cookies.length ? { cookies } : {}), body };
      } catch {
        return reply(500, { error: "authentication request failed" });
      }
    }
    if (method === "POST" && (path === "/api/guest-session" || path === "/api/account/logout" || /^\/api\/account\/(google|github)\/start$/.test(path) ||
        path === "/api/runs" || /^\/api\/runs\/[^/]+\/(lease|renew|results|pause|resume|stop)$/.test(path))) {
      if (!sameOrigin(event, publicOrigin)) return reply(403, { error: "same-origin request required" });
    }
    const accountStart = /^\/api\/account\/(google|github)\/start$/.exec(path);
    if (method === "POST" && accountStart) {
      if (!options.accountAuth) return reply(503, { error: "account sign-in is not configured" });
      try {
        const body = event.body === undefined || event.body === null || event.body === "" ? {} : parseObject(event, maxBodyBytes);
        if (Object.keys(body).length) throw new TypeError("account sign-in body must be empty");
        const guest = await accountGuestBinding(event, options.accountAuth.guestForTokenHash, cookieName);
        const location = await options.accountAuth.login.begin(accountStart[1] as AccountProvider, guest).then(url => url.toString());
        return reply(303, null, { location });
      } catch (error) {
        if (error instanceof TypeError || error instanceof RangeError) return reply(400, { error: error.message });
        return reply(503, { error: "account sign-in is temporarily unavailable" });
      }
    }
    const accountCallback = /^\/api\/account\/callback\/(google|github)$/.exec(path);
    if (method === "GET" && accountCallback) {
      if (!options.accountAuth) return reply(503, { error: "account sign-in is not configured" });
      if (eventOrigin(event) !== publicOrigin) return reply(403, { error: "OAuth callback origin mismatch" });
      try {
        const guest = await accountGuestBinding(event, options.accountAuth.guestForTokenHash, cookieName);
        const query = event.rawQueryString ?? "";
        const callbackUrl = new URL(`${publicOrigin}${path}${query ? `?${query}` : ""}`);
        const result = await options.accountAuth.login.callback(accountCallback[1] as AccountProvider, callbackUrl, guest);
        const sessionHash = accountSessionTokenHash(result.sessionToken);
        if (await options.accountAuth.accounts.accountForSession(sessionHash) !== result.accountId) throw new Error("new account session did not persist");
        const cookie = `${accountCookieName}=${result.sessionToken}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000`;
        return reply(303, null, { location: "/", "set-cookie": cookie });
      } catch (error) {
        const status = error instanceof TypeError || error instanceof RangeError ? 400 : 503;
        return reply(status, { error: status === 400 ? error.message : "account sign-in could not be completed" });
      }
    }
    if (method === "POST" && path === "/api/account/logout") {
      if (options.accountAuth) {
        const token = cookieToken(event, accountCookieName);
        if (token) await options.accountAuth.accounts.revokeSession(accountSessionTokenHash(token)).catch(() => false);
      }
      return reply(204, null, { "set-cookie": `${accountCookieName}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0` });
    }
    if (method === "GET" && path === "/api/account/session") {
      const token = options.accountAuth ? cookieToken(event, accountCookieName) : undefined;
      const legacy = !!token && !!options.accountAuth &&
        !!await options.accountAuth.accounts.accountForSession(accountSessionTokenHash(token));
      const email = options.emailAuth ? await options.emailAuth.accountForRequest(emailRequest(event, publicOrigin)) : undefined;
      const authenticated = legacy || !!email;
      const user = email && options.emailAuth?.profileForRequest
        ? await options.emailAuth.profileForRequest(emailRequest(event, publicOrigin)) : undefined;
      return reply(authenticated ? 200 : 401, { authenticated, ...(user ? { user } : {}),
        ...(options.emailAuth ? { emailAuthEnabled: true } : {}) });
    }

    if (method === "GET" && path === "/api/leaderboard/contributions") {
      if (!options.contributions) return reply(503, { error: "contribution snapshot is unavailable" });
      try {
        const limit = boundedContributionLimit(new URLSearchParams(event.rawQueryString ?? "").get("limit"));
        return reply(200, await options.contributions.readSnapshot(limit) ?? { refreshedAtMs: 0, rows: [] }, { "cache-control": "no-store" });
      } catch (error) {
        if (error instanceof RangeError) return reply(400, { error: error.message });
        return reply(503, { error: "contribution snapshot is temporarily unavailable" });
      }
    }
    if (method === "POST" && path === "/api/guest-session") {
      try {
        const body = event.body === undefined || event.body === null || event.body === "" ? {} : parseObject(event, maxBodyBytes);
        if (Object.keys(body).length !== 0) throw new TypeError("guest-session body must be empty");
      } catch (error) {
        const status = error instanceof RangeError && /too large/.test(error.message) ? 413 : 400;
        return reply(status, { error: error instanceof Error ? error.message : String(error) });
      }
      const token = tokenFactory();
      if (!/^[A-Za-z0-9_-]{32,128}$/.test(token)) return reply(503, { error: "session creation temporarily unavailable" });
      const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
      try {
        const session = await options.port.createGuestSession(tokenHash, idFactory());
        const setCookie = `${cookieName}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax`;
        return reply(201, { guest: { guestId: session.guestId, createdAt: session.createdAt } }, { "set-cookie": setCookie });
      } catch { return reply(503, { error: "session creation temporarily unavailable" }); }
    }
    if (method === "GET" && path === "/api/config") {
      return reply(200, { leaseDurationMs: leasePolicy.leaseDurationMs, leaseRenewalIntervalMs,
        maxOutstandingUnits: leasePolicy.maxOutstandingUnits, maxOutstandingCandidates: leasePolicy.maxOutstandingCandidates });
    }
    if (method === "GET" && path === "/api/campaigns") {
      try { return reply(200, { items: options.listCampaigns ? await options.listCampaigns() : [] }); }
      catch { return reply(503, { error: "campaign configuration temporarily unavailable" }); }
    }
    if (method === "POST" && path === "/api/runs") {
      const principal = await authorize(event).catch(() => null);
      if (!principal) return reply(401, { error: "unauthorized" });
      let body: ReturnType<typeof parseRunBody>;
      try { body = parseRunBody(event, maxBodyBytes); }
      catch (error) {
        const status = error instanceof RangeError && /too large/.test(error.message) ? 413 : 400;
        return reply(status, { error: error instanceof Error ? error.message : String(error) });
      }
      try {
        const run = await options.port.createRun({ runId: idFactory(), guestId: principal.ownerId, ...body });
        return reply(201, { run });
      } catch (error) {
        if (error instanceof TypeError || error instanceof RangeError) return reply(400, { error: error.message });
        return reply(503, { error: "run storage temporarily unavailable" });
      }
    }
    const leaseMatch = /^\/api\/runs\/([^/]+)\/lease$/.exec(path);
    if (method === "POST" && leaseMatch) {
      if (!options.leasePort) return reply(404, { error: "route not available" });
      let runId: string;
      try { runId = decodeURIComponent(leaseMatch[1]); } catch { return reply(400, { error: "invalid run ID encoding" }); }
      if (!runId) return reply(404, { error: "run not found" });
      const principal = await authorize(event).catch(() => null);
      if (!principal) return reply(401, { error: "unauthorized" });
      let request: LeaseRequest;
      try { request = parseLeaseBody(event, maxBodyBytes, runId, leasePolicy); }
      catch (error) {
        const status = error instanceof RangeError && /too large/.test(error.message) ? 413 : 400;
        return reply(status, { error: error instanceof Error ? error.message : String(error) });
      }
      try {
        const outcome = await options.leasePort.leaseOutcome(request, principal.ownerId);
        if (outcome.status === "leased") {
          const { assignment, ...batch } = outcome;
          return reply(200, { ...batch, assignments: (outcome.assignments ?? [assignment]).map(assignedPrefixWire) });
        }
        return reply(200, outcome);
      } catch (error) {
        if (error instanceof TypeError || error instanceof RangeError) return reply(/another guest|does not exist/i.test(error.message) ? 404 : 400, { error: error.message });
        return reply(503, { error: "lease storage temporarily unavailable" });
      }
    }
    const lifecycleMatch = /^\/api\/runs\/([^/]+)\/(status|renew|pause|resume|stop)$/.exec(path);
    if (lifecycleMatch && options.lifecyclePort) {
      let runId: string;
      try { runId = decodeURIComponent(lifecycleMatch[1]); } catch { return reply(400, { error: "invalid run ID encoding" }); }
      if (!runId) return reply(404, { error: "run not found" });
      const principal = await authorize(event).catch(() => null);
      if (!principal) return reply(401, { error: "unauthorized" });
      try {
        const action = lifecycleMatch[2];
        if (method === "GET" && action === "status") {
          const query = new URLSearchParams(event.rawQueryString ?? "");
          const limit = boundedPageLimit(query.get("limit"));
          const cursor = query.get("cursor") ?? undefined;
          return reply(200, await options.lifecyclePort.runStatus(runId, principal.ownerId, { limit, cursor }));
        }
        if (method === "POST" && action === "renew") {
          const body = parseObject(event, maxBodyBytes);
          for (const key of Object.keys(body)) if (!["requestId", "assignment"].includes(key)) throw new TypeError(`request body has unknown field ${key}`);
          if (typeof body.requestId !== "string" || !body.requestId) throw new TypeError("requestId is required");
          const request: LeaseRenewalRequest = { runId, requestId: body.requestId, assignment: parseAssignedInterval(body.assignment), leaseDurationMs: leasePolicy.leaseDurationMs };
          if (request.assignment.runId !== runId) throw new TypeError("assignment belongs to another run");
          const outcome = await options.lifecyclePort.renewLease(request, principal.ownerId);
          return reply(200, outcome.status === "renewed" ? { ...outcome, assignment: assignedPrefixWire(outcome.assignment) } : outcome);
        }
        if (method === "POST" && action === "pause") {
          const body = event.body ? parseObject(event, maxBodyBytes) : {};
          if (Object.keys(body).length) throw new TypeError("pause body must be empty");
          return reply(200, { run: await options.lifecyclePort.pauseRun(runId, principal.ownerId) });
        }
        if (method === "POST" && action === "resume") {
          const body = event.body ? parseObject(event, maxBodyBytes) : {};
          if (Object.keys(body).length) throw new TypeError("resume body must be empty");
          return reply(200, await options.lifecyclePort.resumeRun(runId, principal.ownerId));
        }
        if (method === "POST" && action === "stop") {
          const body = event.body ? parseObject(event, maxBodyBytes) : {};
          for (const key of Object.keys(body)) if (!["limit", "cursor"].includes(key)) throw new TypeError(`stop body has unknown field ${key}`);
          const rawLimit = body.limit === undefined ? 100 : Number(body.limit);
          if (!Number.isSafeInteger(rawLimit) || rawLimit < 1) throw new RangeError("limit must be a positive safe integer");
          const limit = Math.min(100, rawLimit);
          if (body.cursor !== undefined && typeof body.cursor !== "string") throw new TypeError("cursor must be a string");
          const cursor = body.cursor as string | undefined;
          return reply(200, await options.lifecyclePort.stopRun(runId, principal.ownerId, limit, cursor));
        }
      } catch (error) {
        if (error instanceof TypeError || error instanceof RangeError) return reply(/does not exist|another guest/i.test(error.message) ? 404 : 400, { error: error.message });
        return reply(503, { error: "run lifecycle storage temporarily unavailable" });
      }
    }
    const winnersMatch = /^\/api\/runs\/([^/]+)\/evidence\/([^/]+)\/winners$/.exec(path);
    if (method === "GET" && winnersMatch && options.readPort) {
      let runId: string, submissionId: string;
      try { runId = decodeURIComponent(winnersMatch[1]); submissionId = decodeURIComponent(winnersMatch[2]); }
      catch { return reply(400, { error: "invalid path encoding" }); }
      const principal = await authorize(event).catch(() => null);
      if (!principal) return reply(401, { error: "unauthorized" });
      try {
        const run = await options.port.getRun(runId);
        if (!run || run.guestId !== principal.ownerId) return reply(404, { error: "run not found" });
        const query = new URLSearchParams(event.rawQueryString ?? "");
        const limit = boundedPageLimit(query.get("limit"));
        return reply(200, await options.readPort.listEvidenceWinners(runId, submissionId, { limit, cursor: query.get("cursor") ?? undefined }));
      } catch (error) {
        if (error instanceof TypeError || error instanceof RangeError) return reply(/does not exist/i.test(error.message) ? 404 : 400, { error: error.message });
        return reply(503, { error: "evidence storage temporarily unavailable" });
      }
    }
    const receiptMatch = /^\/api\/runs\/([^/]+)\/results$/.exec(path);
    if (method === "POST" && receiptMatch && options.receiptStore) {
      let runId: string;
      try { runId = decodeURIComponent(receiptMatch[1]); } catch { return reply(400, { error: "invalid run ID encoding" }); }
      const principal = await authorize(event).catch(() => null);
      if (!principal) return reply(401, { error: "unauthorized" });
      try {
        const run = await options.port.getRun(runId);
        if (!run || run.guestId !== principal.ownerId) return reply(404, { error: "run not found" });
        const body = parseObject(event, maxBodyBytes);
        for (const key of Object.keys(body)) if (!["submissionId", "assignment", "result", "contentHash"].includes(key))
          throw new TypeError(`request body has unknown field ${key}`);
        const command = canonicalReceiptCommand(body, principal.ownerId);
        if (command.assignment.runId !== runId) return reply(409, { error: "receipt assignment does not belong to this run" });
        return reply(202, { receipt: await options.receiptStore.receive(command) });
      } catch (error) {
        if (error instanceof RangeError) return reply(409, { error: error.message });
        if (error instanceof TypeError) return reply(400, { error: error.message });
        return reply(503, { error: "receipt storage temporarily unavailable" });
      }
    }
    const match = /^\/api\/runs\/([^/]+)$/.exec(path);
    if (method === "GET" && match) {
      let runId: string;
      try { runId = decodeURIComponent(match[1]); } catch { return reply(400, { error: "invalid run ID encoding" }); }
      if (!runId) return reply(404, { error: "run not found" });
      const principal = await authorize(event).catch(() => null);
      if (!principal) return reply(401, { error: "unauthorized" });
      try {
        const run = await options.port.getRun(runId);
        if (!run || run.guestId !== principal.ownerId) return reply(404, { error: "run not found" });
        if (!options.lifecyclePort || !options.readPort) return reply(200, { run });
        const query = new URLSearchParams(event.rawQueryString ?? "");
        const readLimit = (key: string) => {
          const raw = query.get(key); if (raw === null) return 100;
          const value = Number(raw); if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${key} must be a positive integer`);
          return Math.min(value, 100);
        };
        const [status, receipts, evidence, pendingIngestionCount] = await Promise.all([
          options.lifecyclePort.runStatus(runId, principal.ownerId, { limit: readLimit("limit"), cursor: query.get("cursor") ?? undefined }),
          options.readPort.listRunReceipts(runId, { limit: readLimit("receiptLimit"), cursor: query.get("receiptCursor") ?? undefined }),
          options.readPort.listRunEvidence(runId, { limit: readLimit("evidenceLimit"), cursor: query.get("evidenceCursor") ?? undefined }),
          options.readPort.pendingIngestionCount(runId),
        ]);
        return reply(200, { run, ...status, receipts, evidence, pendingIngestionCount });
      } catch (error) {
        if (error instanceof TypeError || error instanceof RangeError) return reply(400, { error: error.message });
        return reply(503, { error: "run storage temporarily unavailable" });
      }
    }
    if (path.startsWith("/api/guest-session") || path.startsWith("/api/account") || path.startsWith("/api/runs")) return reply(405, { error: "method not allowed" });
    return reply(404, { error: "route not found" });
  };
}

async function accountGuestBinding(event: CookieAuthEvent, guestForTokenHash: (tokenHash: string) => Promise<string | undefined> | string | undefined,
  cookieName: string): Promise<{ guestId: string | null; guestSessionTokenHash: string | null }> {
  const token = cookieToken(event, cookieName);
  if (!token) return { guestId: null, guestSessionTokenHash: null };
  const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
  const guestId = await guestForTokenHash(tokenHash);
  return guestId ? { guestId, guestSessionTokenHash: tokenHash } : { guestId: null, guestSessionTokenHash: null };
}
