import { canonicalReceiptCommand } from "./dynamo-receipt-store.ts";
import type { ReceiptStore } from "../../coordinator/core/receipt-store.ts";
import type { GuestRunPort } from "../../coordinator/core/guest-run-port.ts";
import { createGuestCookieAuthorizer } from "./guest-run-api-gateway.ts";

export interface ReceiptGatewayEvent {
  body?: string | null;
  isBase64Encoded?: boolean;
  rawPath?: string;
  path?: string;
  httpMethod?: string;
  headers?: Record<string, string | undefined>;
  cookies?: string[];
  requestContext?: { http?: { method?: string; path?: string } };
}

export interface ReceiptPrincipal { ownerId: string; }

export interface ReceiptGatewayOptions {
  store: ReceiptStore;
  guestRuns: Pick<GuestRunPort, "guestForTokenHash" | "getRun">;
  cookieName?: string;
  maxBodyBytes?: number;
  /** Exact externally visible origin, e.g. https://volunteer.example. */
  publicOrigin: string;
}

function reply(statusCode: number, body: unknown) {
  return { statusCode, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store, private" },
    body: body === null ? "" : JSON.stringify(body) };
}

function parseBody(event: ReceiptGatewayEvent, maxBodyBytes: number): Record<string, unknown> {
  const raw = event.body ?? "";
  const bytes = event.isBase64Encoded ? Buffer.from(raw, "base64") : Buffer.from(raw, "utf8");
  if (bytes.byteLength > maxBodyBytes) throw new RangeError("request body too large");
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString("utf8")); } catch { throw new TypeError("request body must be JSON"); }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new TypeError("request body must be an object");
  const body = parsed as Record<string, unknown>;
  const allowed = new Set(["submissionId", "assignment", "result", "contentHash"]);
  for (const key of Object.keys(body)) if (!allowed.has(key)) throw new TypeError(`request body has unknown field ${key}`);
  for (const key of allowed) if (!(key in body)) throw new TypeError(`request body is missing field ${key}`);
  return body;
}

/** Thin API Gateway HTTP API adapter. Authentication remains an injected deployment concern. */
export function createReceiptApiGatewayHandler(options: ReceiptGatewayOptions) {
  const maxBodyBytes = options.maxBodyBytes ?? 16 * 1024;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) throw new RangeError("maxBodyBytes must be positive");
  let publicOrigin: string;
  try {
    const parsed = new URL(options.publicOrigin);
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) throw new TypeError();
    publicOrigin = parsed.origin;
  } catch { throw new TypeError("publicOrigin must be an absolute origin without path, query, or credentials"); }
  if (!publicOrigin.startsWith("https://")) throw new TypeError("publicOrigin must use HTTPS");
  const authorize = createGuestCookieAuthorizer(options.guestRuns, options.cookieName);
  return async (event: ReceiptGatewayEvent) => {
    const method = event.requestContext?.http?.method ?? event.httpMethod ?? "";
    const path = event.rawPath ?? event.path ?? event.requestContext?.http?.path ?? "";
    if (method !== "POST") return reply(405, { error: "method not allowed" });
    const requestHeaders = Object.fromEntries(Object.entries(event.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value ?? ""]));
    if (requestHeaders["sec-fetch-site"] === "cross-site" || !requestHeaders.origin || (() => {
      try { return new URL(requestHeaders.origin).origin !== publicOrigin; } catch { return true; }
    })()) return reply(403, { error: "same-origin request required" });
    let match: RegExpExecArray | null;
    try { match = /^\/api\/runs\/([^/]+)\/results$/.exec(path); }
    catch { return reply(400, { error: "invalid path" }); }
    if (!match) return reply(404, { error: "route not found" });
    let runId: string;
    try { runId = decodeURIComponent(match[1]); } catch { return reply(400, { error: "invalid run ID encoding" }); }
    if (!runId) return reply(400, { error: "run ID is required" });

    let principal: ReceiptPrincipal | null;
    try { principal = await authorize(event); }
    catch { return reply(401, { error: "unauthorized" }); }
    if (!principal || typeof principal.ownerId !== "string" || principal.ownerId.length === 0)
      return reply(401, { error: "unauthorized" });

    let command;
    try {
      const body = parseBody(event, maxBodyBytes);
      command = canonicalReceiptCommand(body, principal.ownerId);
      if (command.assignment.runId !== runId) return reply(409, { error: "receipt assignment does not belong to this run" });
    } catch (error) {
      const status = error instanceof RangeError && /too large/.test(error.message) ? 413 : 400;
      return reply(status, { error: error instanceof Error ? error.message : String(error) });
    }

    try {
      const run = await options.guestRuns.getRun(runId);
      if (!run || run.guestId !== principal.ownerId) return reply(404, { error: "run not found" });
    } catch { return reply(503, { error: "run storage temporarily unavailable" }); }

    try {
      const receipt = await options.store.receive(command);
      return reply(202, { receipt });
    } catch (error) {
      if (error instanceof RangeError) return reply(409, { error: error.message });
      if (error instanceof TypeError) return reply(400, { error: error.message });
      return reply(503, { error: "receipt storage temporarily unavailable" });
    }
  };
}
