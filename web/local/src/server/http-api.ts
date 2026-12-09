import { randomBytes, randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createAdaptorServer } from "@hono/node-server";
import { Hono } from "hono";
import { CANDIDATE_RANGE_SIZE, parseDecimalUint, UINT64_EXCLUSIVE_END } from "../../../../shared/domain.ts";
import { accountForRequest, enforceSameOrigin, guestForRequest, HttpError, privateHeaders, requestHostUrl, serveStatic } from "./http-api/http.ts";
import { registerAuthRoutes } from "./http-api/routes/auth.ts";
import { registerPublicRoutes } from "./http-api/routes/public.ts";
import { registerRunRoutes } from "./http-api/routes/runs.ts";
import { registerAdminRoutes } from "./http-api/routes/admin.ts";
import type { LocalApiEnvironment, LocalApiOptions, LocalApiService } from "./http-api/types.ts";

export type { LocalApiOptions } from "./http-api/types.ts";

/** Build the application as composable routes and middleware, then adapt it to Node's HTTP server. */
export function createLocalApiServer(service: LocalApiService, options: LocalApiOptions = {}) {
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

  const app = new Hono<LocalApiEnvironment>();
  app.use("*", async (context, next) => {
    try {
      const address = context.env.incoming.socket.address();
      if (typeof address === "string" || !address) throw new HttpError(500, "server is not listening on TCP");
      const listeningPort = (address as AddressInfo).port;
      const origin = requestHostUrl(context.req.raw, listeningPort, options.publicOrigin);
      context.set("requestOrigin", origin);
      if ((context.req.method === "POST" || context.req.method === "PATCH" || context.req.method === "DELETE") && !context.req.path.startsWith("/api/auth/"))
        enforceSameOrigin(context.req.raw, listeningPort, options.publicOrigin);
      await next();
    } finally {
      privateHeaders(context);
    }
  });

  app.onError((error, context) => {
    if (error instanceof HttpError) return context.json({ error: error.message }, error.status);
    if (error instanceof TypeError || error instanceof RangeError || error instanceof SyntaxError)
      return context.json({ error: error.message }, 400);
    return context.json({ error: "internal server error" }, 500);
  });

  app.all("/api/auth/*", context => {
    if (!options.emailAuth) throw new HttpError(503, "email sign-in is disabled in this runtime profile");
    return options.emailAuth.handler(context.req.raw);
  });

  registerAuthRoutes(app, service, options, maxRequestBytes, idFactory, tokenFactory);
  registerAdminRoutes(app, service, options, maxRequestBytes);
  registerPublicRoutes(app, service, options, leaseDurationMs, leaseRenewalIntervalMs, maxOutstandingUnits, maxOutstandingCandidates);
  registerRunRoutes(app, service, {
    maxRequestBytes, maxUnitSize, maxOutstandingUnits, maxOutstandingCandidates, leaseDurationMs,
    idFactory, campaigns: options.campaigns,
    accountAuth: options.accountAuth, emailAuth: options.emailAuth,
  });

  app.notFound(async context => {
    const pathname = new URL(context.req.url).pathname;
    if (options.staticDirectory && context.req.method === "GET" && !pathname.startsWith("/api/")) {
      const response = await serveStatic(options.staticDirectory, pathname);
      if (response) return response;
      throw new HttpError(404, "file not found");
    }
    await requireApiIdentity(context.req.raw, service, options);
    throw new HttpError(404, "route not found");
  });

  return createAdaptorServer({ fetch: (request, bindings) => app.fetch(request, bindings) }) as Server;
}

/** Bind the adapted server to IPv4 loopback only. */
export function listenLocalApi(server: ReturnType<typeof createLocalApiServer>, port = 0): Promise<AddressInfo> {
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

async function requireApiIdentity(request: Request, service: LocalApiService, options: LocalApiOptions): Promise<void> {
  const guestId = await guestForRequest(request, service);
  if (!guestId) throw new HttpError(401, "guest session required");
  if (!options.accountAuth) return;
  const accountId = await accountForRequest(request, options);
  if (!accountId) throw new HttpError(401, "account sign-in required");
  if (!await options.accountAuth.accounts.canReadGuestHistory({ kind: "account", accountId }, guestId))
    throw new HttpError(403, "guest session is not linked to the signed-in account");
}
