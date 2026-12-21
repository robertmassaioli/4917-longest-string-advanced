import { readFile } from "node:fs/promises";
import { extname, relative, resolve, sep } from "node:path";
import type { Context } from "hono";
import type { ApplicationPort } from "../../../../../coordinator/core/application-port.ts";
import { accountSessionTokenHash } from "../../../../../shared/account-login.ts";
import type { LocalApiEnvironment } from "./types.ts";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export const CLIENT_APP_ROUTES = new Set(["account", "admin", "device", "emulator", "generalize", "leaderboard", "live-run", "login", "run-configuration"]);

/** Client route for a contributor profile page, keyed by the public avatar seed (Proposal 045). */
export const CONTRIBUTOR_PROFILE_ROUTE = /^contributors\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class HttpError extends Error {
  readonly status: ContentfulStatusCode;
  constructor(status: ContentfulStatusCode, message: string) {
    super(message);
    this.status = status;
  }
}

export function privateHeaders(context: Context<LocalApiEnvironment>): void {
  context.header("Cache-Control", "no-store, private");
  context.header("Pragma", "no-cache");
  context.header("Vary", "Cookie");
  context.header("X-Content-Type-Options", "nosniff");
}

export function parseObject(value: unknown, required: string[], optional: string[] = []): Record<string, unknown> {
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

function cancelBody(request: Request): void {
  void request.body?.cancel().catch(() => undefined);
}

export async function readJson(request: Request, limit: number): Promise<unknown> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null && (!/^\d+$/.test(contentLength) || Number(contentLength) > limit)) {
    cancelBody(request);
    throw new HttpError(413, "request body too large");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body) {
    for await (const chunk of request.body) {
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      size += bytes.byteLength;
      if (size > limit) {
        cancelBody(request);
        throw new HttpError(413, "request body too large");
      }
      chunks.push(bytes);
    }
  }
  if (size === 0) throw new HttpError(400, "request body is required");
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") throw new HttpError(415, "Content-Type must be application/json");
  try {
    const body = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder().decode(body)) as unknown;
  } catch {
    throw new HttpError(400, "malformed JSON body");
  }
}

export async function requireEmptyForm(request: Request, limit: number): Promise<void> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null && (!/^\d+$/.test(contentLength) || Number(contentLength) > limit)) {
    cancelBody(request);
    throw new HttpError(413, "request body too large");
  }
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/x-www-form-urlencoded") throw new HttpError(415, "Content-Type must be application/x-www-form-urlencoded");
  let size = 0;
  if (request.body) {
    for await (const chunk of request.body) {
      size += chunk instanceof Uint8Array ? chunk.byteLength : new TextEncoder().encode(String(chunk)).byteLength;
      if (size > limit) { cancelBody(request); throw new HttpError(413, "request body too large"); }
    }
  }
  if (size !== 0) throw new HttpError(400, "account sign-in form must be empty");
}

export function requestHostUrl(request: Request, listeningPort: number, publicOrigin?: string): URL {
  const host = request.headers.get("host");
  if (!host) throw new HttpError(400, "Host header is required");
  let hostUrl: URL;
  try { hostUrl = new URL(`http://${host}`); } catch { throw new HttpError(400, "invalid Host header"); }
  const hostname = hostUrl.hostname.toLowerCase();
  const hostPort = Number(hostUrl.port || "80");
  const acceptedPorts = listeningPort === 8000 ? new Set([8000, 5174]) : new Set([listeningPort]);
  if (publicOrigin) {
    const configured = new URL(publicOrigin);
    if (hostname === configured.hostname.toLowerCase() && hostUrl.host.toLowerCase() === configured.host.toLowerCase() &&
        request.headers.get("x-forwarded-proto") === "https") return configured;
  }
  if (!new Set(["127.0.0.1", "localhost"]).has(hostname) || !acceptedPorts.has(hostPort)) {
    throw new HttpError(403, "local API accepts loopback Host headers only");
  }
  return hostUrl;
}

/** Use the configured public origin for link callbacks only when the trusted proxy forwards that exact host. */
export function publicRequestOrigin(request: Request, fallback: URL, publicOrigin?: string): URL {
  if (!publicOrigin) return fallback;
  const configured = new URL(publicOrigin);
  const forwardedHost = request.headers.get("x-forwarded-host")?.toLowerCase();
  const forwardedProto = request.headers.get("x-forwarded-proto")?.toLowerCase();
  return forwardedHost === configured.host.toLowerCase() && forwardedProto === configured.protocol.slice(0, -1)
    ? configured
    : fallback;
}

export function enforceSameOrigin(request: Request, listeningPort: number, publicOrigin?: string): void {
  const hostUrl = requestHostUrl(request, listeningPort, publicOrigin);
  const origin = request.headers.get("origin");
  if (!origin) throw new HttpError(403, "Origin header is required for writes");
  let originUrl: URL;
  try { originUrl = new URL(origin); } catch { throw new HttpError(403, "invalid Origin header"); }
  if (originUrl.origin !== origin || originUrl.origin !== hostUrl.origin ||
      (hostUrl.protocol === "https:" ? originUrl.protocol !== "https:" : originUrl.protocol !== "http:")) {
    throw new HttpError(403, "cross-origin writes are not allowed");
  }
}

export function cookieToken(request: Request, cookieName = "p18_account"): string | undefined {
  const cookies = request.headers.get("cookie")?.split(";") ?? [];
  for (const cookie of cookies) {
    const separator = cookie.indexOf("=");
    if (separator < 0 || cookie.slice(0, separator).trim() !== cookieName) continue;
    const token = cookie.slice(separator + 1).trim();
    return token.length > 0 ? token : undefined;
  }
  return undefined;
}

export async function serveStatic(directory: string, pathname: string): Promise<Response | undefined> {
  let decoded: string;
  try { decoded = decodeURIComponent(pathname); } catch { throw new HttpError(400, "invalid path encoding"); }
  const normalized = decoded.replace(/^\/+/, "") || "index.html";
  const routePath = normalized.replace(/\/+$/, "");
  const assetPath = CLIENT_APP_ROUTES.has(routePath) || CONTRIBUTOR_PROFILE_ROUTE.test(routePath) ? "index.html" : normalized;
  const publicAssets = new Set([
    "index.html", "app.js", "app.css", "brand-mark.svg", "candidate-range.js", "candidate-batch-planner.js", "canonical-result.js", "local-time-resolver.js", "solve-config.js", "run-schedule.js", "upload-queue.js", "assigned-unit-backend.js", "cpu-worker-pool.js", "evaluator-worker.js",
    "wasm-completion-pool.js", "wasm-completion-worker.js", "wide-gpu-reduction.js", "assigned-cpu-progress.js", "protobuf-api.js", "solver.wgsl", "solver-search.wgsl", "solver-search-wide.wgsl", "solver-search-wide-tiled.wgsl", "machine.wasm", "machine.js",
  ]);
  const hashedBuildAsset = /^assets\/(?:program-emulator\.worker|generalization\.worker|evaluator-worker|machine)-[A-Za-z0-9_-]+\.(?:js|wasm)$/;
  // Vite's lazily loaded chunks, such as the Meshvatar models.
  const hashedBuildChunk = /^chunks\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*-[A-Za-z0-9_-]+\.js$/;
  if (assetPath.startsWith("wasm/")) {
    if (!/^wasm\/machine\.(?:js|wasm)$/.test(assetPath)) throw new HttpError(404, "file not found");
  } else if (!publicAssets.has(assetPath) && !hashedBuildAsset.test(assetPath) && !hashedBuildChunk.test(assetPath)) throw new HttpError(404, "file not found");
  const root = resolve(directory);
  const target = resolve(root, assetPath);
  const pathFromRoot = relative(root, target);
  if (pathFromRoot === ".." || pathFromRoot.startsWith(`..${sep}`) || resolve(root, pathFromRoot) !== target) {
    throw new HttpError(404, "file not found");
  }
  let body: Buffer;
  try { body = await readFile(target); } catch { return undefined; }
  const contentTypes: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".wasm": "application/wasm",
    ".wgsl": "text/plain; charset=utf-8",
    ".svg": "image/svg+xml",
  };
  return new Response(body as BodyInit, { status: 200, headers: {
    "Content-Type": contentTypes[extname(target)] ?? "application/octet-stream",
    "Content-Length": String(body.byteLength),
  } });
}

export async function accountForRequest(request: Request, options: {
  accountAuth?: { accounts: { accountForSession(tokenHash: string): Promise<string | undefined> } };
  emailAuth?: { accountForRequest(headers: Headers): Promise<string | undefined> };
  nativeDeviceAuth?: { accountForAccessToken(token: string): { accountId: string; deviceId: string } | undefined };
}): Promise<string | undefined> {
  const accountToken = cookieToken(request, "p18_account");
  const cookieAccount = (accountToken && options.accountAuth
    ? await options.accountAuth.accounts.accountForSession(accountSessionTokenHash(accountToken))
    : undefined) ?? (options.emailAuth ? await options.emailAuth.accountForRequest(request.headers) : undefined);
  if (cookieAccount) return cookieAccount;
  const pathname = new URL(request.url).pathname;
  const workerCampaignRoute = /^\/api\/v1\/campaigns\/[^/]+(?:\/|$)/.test(pathname);
  const bearer = request.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]{32,})$/)?.[1];
  return workerCampaignRoute && bearer ? options.nativeDeviceAuth?.accountForAccessToken(bearer)?.accountId : undefined;
}
