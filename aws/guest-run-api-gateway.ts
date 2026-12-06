import { createHash, randomBytes, randomUUID } from "node:crypto";
import { candidateSpaceSize, parseAssignedInterval, parseDecimalUint } from "../shared/domain.ts";
import type { CreateRunInput, LeaseRenewalRequest, RunStopCondition } from "../coordinator/core/contracts.ts";
import type { GuestRunPort } from "../coordinator/core/guest-run-port.ts";
import type { LeaseRequest } from "../coordinator/core/contracts.ts";
import type { GuestLeasePort } from "../coordinator/core/guest-lease-port.ts";
import type { GuestRunLifecyclePort } from "../coordinator/core/guest-run-lifecycle-port.ts";

export interface GuestRunGatewayEvent {
  body?: string | null;
  isBase64Encoded?: boolean;
  rawPath?: string;
  path?: string;
  httpMethod?: string;
  headers?: Record<string, string | undefined>;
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
}

const TOKEN_COOKIE = "p18_guest";
function reply(statusCode: number, body: unknown, headers: Record<string, string> = {}) {
  return { statusCode, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store, private", ...headers },
    body: body === null ? "" : JSON.stringify(body) };
}
function headers(event: GuestRunGatewayEvent): Record<string, string> {
  return Object.fromEntries(Object.entries(event.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value ?? ""]));
}
function methodOf(event: GuestRunGatewayEvent): string { return event.requestContext?.http?.method ?? event.httpMethod ?? ""; }
function pathOf(event: GuestRunGatewayEvent): string { return event.rawPath ?? event.path ?? event.requestContext?.http?.path ?? ""; }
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
function parseLeaseBody(event: GuestRunGatewayEvent, maxBodyBytes: number, runId: string): LeaseRequest {
  const body = parseObject(event, maxBodyBytes);
  const allowed = new Set(["requestId", "requestedCandidates", "leaseDurationMs", "maxOutstandingUnits", "maxOutstandingCandidates"]);
  for (const key of Object.keys(body)) if (!allowed.has(key)) throw new TypeError(`request body has unknown field ${key}`);
  if (typeof body.requestId !== "string" || body.requestId.length === 0) throw new TypeError("requestId must be a non-empty string");
  if (typeof body.requestedCandidates !== "string") throw new TypeError("requestedCandidates must be a decimal string");
  if (typeof body.leaseDurationMs !== "number" || !Number.isSafeInteger(body.leaseDurationMs) || body.leaseDurationMs <= 0)
    throw new RangeError("leaseDurationMs must be a positive safe integer");
  if (body.maxOutstandingUnits !== undefined && (typeof body.maxOutstandingUnits !== "number" || !Number.isSafeInteger(body.maxOutstandingUnits) || body.maxOutstandingUnits < 1))
    throw new RangeError("maxOutstandingUnits must be a positive safe integer");
  if (body.maxOutstandingCandidates !== undefined && typeof body.maxOutstandingCandidates !== "string")
    throw new TypeError("maxOutstandingCandidates must be a decimal string");
  const request: LeaseRequest = { runId, requestId: body.requestId, requestedCandidates: body.requestedCandidates, leaseDurationMs: body.leaseDurationMs };
  if (body.maxOutstandingUnits !== undefined) request.maxOutstandingUnits = body.maxOutstandingUnits as number;
  if (body.maxOutstandingCandidates !== undefined) request.maxOutstandingCandidates = body.maxOutstandingCandidates as string;
  return request;
}
type CookieAuthEvent = Pick<GuestRunGatewayEvent, "headers">;
function cookieToken(event: CookieAuthEvent, cookieName: string): string | undefined {
  const raw = headers(event).cookie;
  if (!raw) return undefined;
  const matches = raw.split(";").map(part => part.trim()).filter(part => part.startsWith(`${cookieName}=`));
  if (matches.length !== 1) return undefined;
  const token = matches[0].slice(cookieName.length + 1);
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

function sameOrigin(event: GuestRunGatewayEvent): boolean {
  const requestHeaders = headers(event);
  if (requestHeaders["sec-fetch-site"] === "cross-site") return false;
  const origin = requestHeaders.origin;
  const host = requestHeaders.host ?? event.requestContext?.domainName;
  if (!origin || !host) return false;
  const forwarded = requestHeaders["x-forwarded-proto"]?.split(",")[0]?.trim();
  const protocol = forwarded || (event.requestContext?.http?.protocol?.startsWith("HTTP/") ? "https" : undefined);
  if (!protocol || !/^(https?)$/i.test(protocol)) return false;
  try { return new URL(origin).origin === new URL(`${protocol.toLowerCase()}://${host}`).origin; }
  catch { return false; }
}

/** Thin API Gateway handler for guest sessions and inert run create/read operations. */
export function createGuestRunApiGatewayHandler(options: GuestRunGatewayOptions) {
  const cookieName = options.cookieName ?? TOKEN_COOKIE;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(cookieName)) throw new TypeError("cookieName is invalid");
  const maxBodyBytes = options.maxBodyBytes ?? 16 * 1024;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) throw new RangeError("maxBodyBytes must be positive");
  const tokenFactory = options.tokenFactory ?? (() => randomBytes(32).toString("base64url"));
  const idFactory = options.idFactory ?? randomUUID;
  const authorize = createGuestCookieAuthorizer(options.port, cookieName);
  return async (event: GuestRunGatewayEvent) => {
    const method = methodOf(event), path = pathOf(event);
    if (method === "POST" && (path === "/api/guest-session" || path === "/api/runs" || /^\/api\/runs\/[^/]+\/(lease|renew|pause|resume|stop)$/.test(path))) {
      if (!sameOrigin(event)) return reply(403, { error: "same-origin request required" });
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
      try { request = parseLeaseBody(event, maxBodyBytes, runId); }
      catch (error) {
        const status = error instanceof RangeError && /too large/.test(error.message) ? 413 : 400;
        return reply(status, { error: error instanceof Error ? error.message : String(error) });
      }
      try {
        const outcome = await options.leasePort.leaseOutcome(request, principal.ownerId);
        return reply(200, { outcome });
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
          const limitRaw = query.get("limit");
          const limit = limitRaw === null ? undefined : Number(limitRaw);
          const cursor = query.get("cursor") ?? undefined;
          return reply(200, await options.lifecyclePort.runStatus(runId, principal.ownerId, { limit, cursor }));
        }
        if (method === "POST" && action === "renew") {
          const body = parseObject(event, maxBodyBytes);
          if (typeof body.requestId !== "string" || typeof body.leaseDurationMs !== "number" || !Number.isSafeInteger(body.leaseDurationMs))
            throw new TypeError("requestId and positive leaseDurationMs are required");
          const request: LeaseRenewalRequest = { runId, requestId: body.requestId, assignment: parseAssignedInterval(body.assignment), leaseDurationMs: body.leaseDurationMs };
          if (request.assignment.runId !== runId) throw new TypeError("assignment belongs to another run");
          return reply(200, await options.lifecyclePort.renewLease(request, principal.ownerId));
        }
        if (method === "POST" && action === "pause") {
          parseObject(event, maxBodyBytes);
          return reply(200, { run: await options.lifecyclePort.pauseRun(runId, principal.ownerId) });
        }
        if (method === "POST" && action === "resume") {
          parseObject(event, maxBodyBytes);
          return reply(200, await options.lifecyclePort.resumeRun(runId, principal.ownerId));
        }
        if (method === "POST" && action === "stop") {
          const body = event.body ? parseObject(event, maxBodyBytes) : {};
          const limit = body.limit === undefined ? undefined : Number(body.limit);
          const cursor = body.cursor === undefined ? undefined : String(body.cursor);
          return reply(200, await options.lifecyclePort.stopRun(runId, principal.ownerId, limit, cursor));
        }
      } catch (error) {
        if (error instanceof TypeError || error instanceof RangeError) return reply(/does not exist|another guest/i.test(error.message) ? 404 : 400, { error: error.message });
        return reply(503, { error: "run lifecycle storage temporarily unavailable" });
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
        return reply(200, { run });
      } catch { return reply(503, { error: "run storage temporarily unavailable" }); }
    }
    if (path.startsWith("/api/guest-session") || path.startsWith("/api/runs")) return reply(405, { error: "method not allowed" });
    return reply(404, { error: "route not found" });
  };
}
