import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createAdaptorServer } from "@hono/node-server";
import { Hono, type MiddlewareHandler } from "hono";
import { parseDecimalUint, UINT64_EXCLUSIVE_END } from "../../../../shared/domain.ts";
import { accountForRequest, enforceSameOrigin, HttpError, privateHeaders, requestHostUrl, serveStatic } from "./http-api/http.ts";
import { registerAuthRoutes } from "./http-api/routes/auth.ts";
import { registerPublicRoutes } from "./http-api/routes/public.ts";
import { registerAdminRoutes } from "./http-api/routes/admin.ts";
import { registerAccountCampaignRoutes } from "./http-api/routes/runs.ts";
import type { LocalApiEnvironment, LocalApiOptions, LocalApiService } from "./http-api/types.ts";
import { protobufError, ProtobufTransportError } from "../../../../shared/protobuf.ts";

export type { LocalApiOptions } from "./http-api/types.ts";

/** Build the application as composable routes and middleware, then adapt it to Node's HTTP server. */
export function createLocalApiServer(service: LocalApiService, options: LocalApiOptions = {}) {
  const maxRequestBytes = options.maxRequestBytes ?? 16 * 1024;
  const maxOutstandingUnits = options.maxOutstandingUnitsPerAccount ?? 10;
  const maxOutstandingCandidates = parseDecimalUint(options.maxOutstandingCandidatesPerAccount ?? "687194767360",
    "maxOutstandingCandidatesPerAccount", UINT64_EXCLUSIVE_END);
  if (!Number.isSafeInteger(maxRequestBytes) || maxRequestBytes <= 0) throw new RangeError("maxRequestBytes must be a positive safe integer");
  if (!Number.isSafeInteger(maxOutstandingUnits) || maxOutstandingUnits <= 0) throw new RangeError("maxOutstandingUnitsPerAccount must be a positive safe integer");
  if (maxOutstandingCandidates === 0n) throw new RangeError("maxOutstandingCandidatesPerAccount must be positive");
  const idFactory = options.idFactory ?? randomUUID;

  const app = new Hono<LocalApiEnvironment>();
  app.use("*", async (context, next) => {
    try {
      const address = context.env.incoming.socket.address();
      if (typeof address === "string" || !address) throw new HttpError(500, "server is not listening on TCP");
      const listeningPort = (address as AddressInfo).port;
      const origin = requestHostUrl(context.req.raw, listeningPort, options.publicOrigin);
      context.set("requestOrigin", origin);
      const nativePublicPost = context.req.method === "POST" &&
        ["/api/native/device-authorization", "/api/native/device-token", "/api/native/device-revoke"].includes(context.req.path);
      const nativeWorkerPost = context.req.method === "POST" && /^\/api\/v1\/campaigns\/[^/]+(?:\/leases|\/results:batch)$/.test(context.req.path) &&
        /^Bearer [A-Za-z0-9_-]{32,}$/.test(context.req.header("authorization") ?? "");
      if (context.req.method === "POST" && !context.req.path.startsWith("/api/auth/") && !nativePublicPost && !nativeWorkerPost)
        enforceSameOrigin(context.req.raw, listeningPort, options.publicOrigin);
      await next();
    } finally {
      privateHeaders(context);
    }
  });

  app.use("/api/v1/*", requireProtobufAccept);

  app.onError((error, context) => {
    if (isProtobufRoute(context.req.path)) {
      if (error instanceof ProtobufTransportError)
        return protobufError(error.code, error.message, error.status);
      if (error instanceof HttpError) return protobufError("request_failed", error.message, error.status);
      if (error instanceof TypeError || error instanceof RangeError || error instanceof SyntaxError)
        return protobufError("invalid_request", error.message, 400);
      return protobufError("internal_error", "internal server error", 500, true);
    }
    if (error instanceof HttpError) return context.json({ error: error.message }, error.status);
    if (error instanceof TypeError || error instanceof RangeError || error instanceof SyntaxError)
      return context.json({ error: error.message }, 400);
    return context.json({ error: "internal server error" }, 500);
  });

  app.all("/api/auth/*", context => {
    if (!options.emailAuth) throw new HttpError(503, "email sign-in is disabled in this runtime profile");
    return options.emailAuth.handler(context.req.raw);
  });

  registerAuthRoutes(app, options, maxRequestBytes);
  registerAdminRoutes(app, service, options, maxRequestBytes);
  registerPublicRoutes(app, service, options, maxOutstandingUnits, maxOutstandingCandidates);
  registerAccountCampaignRoutes(app, service, {
    maxRequestBytes, maxOutstandingUnits, maxOutstandingCandidates,
    idFactory, campaigns: options.campaigns,
    accountAuth: options.accountAuth, emailAuth: options.emailAuth, nativeDeviceAuth: options.nativeDeviceAuth,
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

function isProtobufRoute(path: string): boolean {
  return path.startsWith("/api/v1/");
}

const requireProtobufAccept: MiddlewareHandler<LocalApiEnvironment> = async (context, next) => {
  const accept = context.req.header("Accept")?.split(",").some(value =>
    value.trim().split(";", 1)[0]?.toLowerCase() === "application/protobuf");
  if (!accept) return protobufError("unsupported_media_type", "Accept must include application/protobuf", 406);
  await next();
};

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
  const accountId = await accountForRequest(request, options);
  if (!accountId) throw new HttpError(401, "account sign-in required");
}
