import { randomUUID } from "node:crypto";
import type { LocalApiApp, LocalApiOptions, LocalApiService } from "../types.ts";
import { accountForRequest, HttpError, readJson, parseObject } from "../http.ts";
import { AccountAuthorizationError, ADMIN_CAPABILITIES, type AdminCapability, type AccountAuthorization, type AccountAuthorizationListItem } from "../../../../../../shared/account.ts";

export function registerAdminRoutes(app: LocalApiApp, service: LocalApiService, options: LocalApiOptions, maxRequestBytes: number): void {
  app.get("/api/admin/campaigns/:campaignId/evaluators", async context => {
    await requireCapability(context.req.raw, options, "campaign.manage");
    const campaignId = context.req.param("campaignId");
    if (!options.campaigns?.some(campaign => campaign.campaignId === campaignId)) throw new HttpError(404, "campaign not found");
    if (!service.listCertifiedEvaluators) throw new HttpError(503, "evaluator certification is unavailable");
    return context.json({ items: service.listCertifiedEvaluators(campaignId) });
  });

  app.post("/api/admin/campaigns/:campaignId/evaluators", async context => {
    const body = parseObject(await readJson(context.req.raw, maxRequestBytes),
      ["semanticsRevision", "buildId", "backend", "platform", "reason"]);
    for (const key of ["semanticsRevision", "buildId", "backend", "platform", "reason"])
      if (typeof body[key] !== "string" || !(body[key] as string).trim() || (body[key] as string).length > 200)
        throw new HttpError(400, `${key} must contain 1 to 200 characters`);
    const principal = await requireCapability(context.req.raw, options, "campaign.manage");
    const campaignId = context.req.param("campaignId");
    if (!options.campaigns?.some(campaign => campaign.campaignId === campaignId)) throw new HttpError(404, "campaign not found");
    if (!service.certifyEvaluator) throw new HttpError(503, "evaluator certification is unavailable");
    try {
      service.certifyEvaluator({ campaignId, semanticsRevision: body.semanticsRevision as string, buildId: body.buildId as string,
        backend: body.backend as string, platform: body.platform as string, reason: (body.reason as string).trim(), actorAccountId: principal.accountId });
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) throw new HttpError(400, error.message);
      throw error;
    }
    return context.json({ items: service.listCertifiedEvaluators?.(campaignId) ?? [] });
  });

  app.post("/api/admin/campaigns/:campaignId/evaluators/:buildId/revoke", async context => {
    const body = parseObject(await readJson(context.req.raw, maxRequestBytes), ["semanticsRevision", "reason"]);
    if (typeof body.semanticsRevision !== "string" || !body.semanticsRevision || typeof body.reason !== "string" || body.reason.trim().length < 3)
      throw new HttpError(400, "semanticsRevision and a reason of at least 3 characters are required");
    const principal = await requireCapability(context.req.raw, options, "campaign.manage");
    const campaignId = context.req.param("campaignId");
    if (!service.revokeEvaluator) throw new HttpError(503, "evaluator certification is unavailable");
    const revoked = service.revokeEvaluator({ campaignId, semanticsRevision: body.semanticsRevision, buildId: context.req.param("buildId"),
      reason: body.reason.trim(), actorAccountId: principal.accountId });
    if (!revoked) throw new HttpError(404, "certified evaluator build not found");
    return context.json({ items: service.listCertifiedEvaluators?.(campaignId) ?? [] });
  });

  app.get("/api/admin/overview", async context => {
    const principal = await requireAdministrator(context.req.raw, options);
    const campaigns = options.campaigns ?? (service.listCampaigns ? await service.listCampaigns() : []);
    const campaignStates = campaigns.map(campaign => service.campaignDispatchState?.(campaign.campaignId));
    const campaignOperations = await Promise.all(campaigns.map(async campaign => {
      if (!service.campaignOperationalSummary) return undefined;
      try { return await service.campaignOperationalSummary(campaign.campaignId); }
      catch { return undefined; }
    }));
    const readyInventory = campaigns.map(campaign => {
      if (!service.readyRangeInventory || campaign.length !== 16) return undefined;
      try { return service.readyRangeInventory(campaign.campaignId); } catch { return undefined; }
    });
    return context.json({
      principal: { accountId: principal.accountId, role: principal.authorization.role, capabilities: principal.authorization.capabilities },
      campaigns: campaigns.map((campaign, index) => {
        const operations = campaignOperations[index];
        const operationalStatus = operations ? "available" : "unavailable";
        return { campaignId: campaign.campaignId, name: `Length ${campaign.length}`, length: campaign.length,
          status: campaignStates[index]?.paused ? "paused" : "dispatch open", dispatchPaused: campaignStates[index]?.paused ?? false,
          dispatchReason: campaignStates[index]?.reason ?? null, dispatchChangedAt: campaignStates[index]?.changedAt ?? null,
          dispatchChangedBy: campaignStates[index]?.changedBy ?? null, generation: null, generationStatus: "unavailable",
          activeLeases: operations?.activeLeases ?? null, activeLeasesStatus: operationalStatus,
          expiredLeases: operations?.expiredLeases ?? null, expiredLeasesStatus: operationalStatus,
          pendingIngestion: operations?.pendingIngestion ?? null, pendingIngestionStatus: operationalStatus,
          pendingValidation: operations?.pendingValidation ?? null, pendingValidationStatus: operationalStatus,
          readyInventory: readyInventory[index] ?? null,
          pendingReviews: null, pendingReviewsStatus: "unknown", operationalObservedAt: operations?.observedAt ?? null,
          serviceHealth: { api: "available", allocator: "unknown", replay: "unknown",
            operationalReadModel: operationalStatus } };
      }),
      health: { api: "available", checkedAt: new Date().toISOString() },
      review: { pending: null, trustedSingleReportCoverage: null },
      campaignOperationsSupported: Boolean(service.setCampaignDispatch),
      storage: (() => { try { return service.storageOverview?.() ?? null; } catch { return null; } })(),
    });
  });

  app.get("/api/admin/accounts", async context => {
    const principal = await requireAdministrator(context.req.raw, options);
    const mayManageAccounts = ["accounts.grant_admin", "accounts.manage_admin_capabilities", "accounts.set_trusted", "campaign.block_candidates"]
      .some(capability => principal.authorization.capabilities.includes(capability as AdminCapability));
    if (!mayManageAccounts) throw new HttpError(403, "account-management capability is required");
    const query = context.req.query("query")?.trim();
    const cursor = context.req.query("cursor");
    const limitText = context.req.query("limit");
    const limit = limitText === undefined ? 50 : Number(limitText);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new HttpError(400, "limit must be an integer from 1 through 100");
    if (query && query.length > 200) throw new HttpError(400, "query is too long");
    if (cursor !== undefined && cursor.length > 2048) throw new HttpError(400, "cursor is too long");
    const page = await options.accountAuth!.accounts.listAuthorizations({ query, limit, cursor });
    const items = await Promise.all(page.accounts.map(async account =>
      accountRow(account, await options.accountAuth!.accounts.robohashIdForAccount(account.accountId))));
    return context.json({ items, nextCursor: page.nextCursor });
  });

  app.patch("/api/admin/accounts/:accountId", async context => {
    const body = parseObject(await readJson(context.req.raw, maxRequestBytes), ["reason", "expectedVersion"],
      ["role", "capabilities", "trustStatus", "candidateAccess"]);
    const targetAccountId = context.req.param("accountId");
    if (typeof body.reason !== "string" || body.reason.trim().length < 3 || body.reason.length > 500)
      throw new HttpError(400, "reason must contain between 3 and 500 characters");
    if (!Number.isSafeInteger(body.expectedVersion) || (body.expectedVersion as number) < 1)
      throw new HttpError(400, "expectedVersion must be a positive integer");
    const changes = ["role", "capabilities", "trustStatus", "candidateAccess"].filter(key => key in body);
    if (changes.length !== 1) throw new HttpError(400, "submit exactly one authorization change at a time");

    const principal = await requireAdministrator(context.req.raw, options);
    const field = changes[0];
    const capability = field === "role" ? "accounts.grant_admin"
      : field === "capabilities" ? "accounts.manage_admin_capabilities"
      : field === "trustStatus" ? "accounts.set_trusted" : "campaign.block_candidates";
    await requirePrincipalCapability(principal.authorization, capability);
    if (field === "capabilities") {
      if (!Array.isArray(body.capabilities) || !body.capabilities.every(item => typeof item === "string" && ADMIN_CAPABILITIES.includes(item as AdminCapability)))
        throw new HttpError(400, "capabilities must contain only known administrator capabilities");
      const target = await options.accountAuth!.accounts.authorizationForAccount(targetAccountId).catch(() => undefined);
      if (!target) throw new HttpError(404, "account not found");
      const newlyGranted = (body.capabilities as AdminCapability[]).filter(item => !target.capabilities.includes(item));
      if (!newlyGranted.every(item => principal.authorization.capabilities.includes(item)))
        throw new HttpError(403, "you cannot delegate a capability you do not hold");
    }
    if (field === "role" || field === "capabilities") {
      const target = await options.accountAuth!.accounts.authorizationForAccount(targetAccountId).catch(() => undefined);
      const remainingAdminCapabilities = field === "role" && body.role === "user" ? []
        : field === "capabilities" ? body.capabilities as AdminCapability[] : target?.capabilities ?? [];
      if (target?.role === "administrator" &&
          (!remainingAdminCapabilities.includes("accounts.grant_admin") || !remainingAdminCapabilities.includes("accounts.manage_admin_capabilities"))) {
        const accounts = await options.accountAuth!.accounts.listAuthorizations({ limit: 100 });
        const recoveryAdminRemains = accounts.accounts.some(account => account.accountId !== targetAccountId && account.role === "administrator" &&
          account.capabilities.includes("accounts.grant_admin") && account.capabilities.includes("accounts.manage_admin_capabilities"));
        if (!recoveryAdminRemains) throw new HttpError(409, "cannot remove the last administrator recovery account");
      }
    }

    const change = { actorAccountId: principal.accountId, targetAccountId, reason: body.reason.trim(),
      requestId: randomUUID(), expectedVersion: body.expectedVersion as number };
    let updated: AccountAuthorization;
    try {
      if (field === "role") {
        if (body.role !== "user" && body.role !== "administrator") throw new HttpError(400, "role is invalid");
        updated = await options.accountAuth!.accounts.setAccountRole({ ...change, role: body.role });
      } else if (field === "trustStatus") {
        if (body.trustStatus !== "trusted" && body.trustStatus !== "untrusted") throw new HttpError(400, "trustStatus is invalid");
        updated = await options.accountAuth!.accounts.setTrustStatus({ ...change, trustStatus: body.trustStatus });
      } else if (field === "candidateAccess") {
        if (body.candidateAccess !== "allowed" && body.candidateAccess !== "blocked") throw new HttpError(400, "candidateAccess is invalid");
        updated = await options.accountAuth!.accounts.setCandidateAccess({ ...change, candidateAccess: body.candidateAccess });
      } else {
        updated = await options.accountAuth!.accounts.setAdminCapabilities({ ...change, capabilities: body.capabilities as AdminCapability[] });
      }
    } catch (error) {
      if (error instanceof TypeError) throw new HttpError(400, error.message);
      if (error instanceof RangeError) throw new HttpError(409, error.message);
      if (error instanceof AccountAuthorizationError) throw new HttpError(403, error.message);
      throw error;
    }
    return context.json(accountRow(updated, await options.accountAuth!.accounts.robohashIdForAccount(updated.accountId)));
  });

  app.get("/api/admin/audit", async context => {
    await requireCapability(context.req.raw, options, "admin.audit.read");
    const targetAccountId = context.req.query("targetAccountId");
    const before = context.req.query("before");
    const limitText = context.req.query("limit");
    const limit = limitText === undefined ? 50 : Number(limitText);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new HttpError(400, "limit must be an integer from 1 through 200");
    try {
      const items = await options.accountAuth!.accounts.auditHistory({ targetAccountId, before, limit });
      const actorIds = [...new Set(items.map(item => item.actorAccountId))];
      const actors = await Promise.all(actorIds.map(async accountId => {
        const [page, robohashId] = await Promise.all([
          options.accountAuth!.accounts.listAuthorizations({ query: accountId, limit: 1 }),
          options.accountAuth!.accounts.robohashIdForAccount(accountId),
        ]);
        const account = page.accounts.find(candidate => candidate.accountId === accountId);
        return [accountId, { accountId, email: account?.email, role: account?.role, robohashId }] as const;
      }));
      const actorById = new Map(actors);
      return context.json({ items: items.map(item => ({ ...item, actor: actorById.get(item.actorAccountId) })) });
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) throw new HttpError(400, error.message);
      throw error;
    }
  });

  app.get("/api/admin/runs/:runId/validation", async context => {
    await requireCapability(context.req.raw, options, "validation.read");
    const runId = context.req.param("runId");
    const run = await service.getRun(runId);
    if (!run) throw new HttpError(404, "run not found");

    const statusLimit = pageLimit(context.req.query("limit"), "limit");
    const receiptLimit = pageLimit(context.req.query("receiptLimit"), "receiptLimit");
    const evidenceLimit = pageLimit(context.req.query("evidenceLimit"), "evidenceLimit");
    const [status, receipts, evidence, pendingIngestionCount] = await Promise.all([
      service.runStatus(runId, { limit: statusLimit, cursor: context.req.query("cursor") }),
      service.listRunReceipts(runId, { limit: receiptLimit, cursor: context.req.query("receiptCursor") }),
      service.listRunEvidence(runId, { limit: evidenceLimit, cursor: context.req.query("evidenceCursor") }),
      service.pendingIngestionCount(runId),
    ]);
    return context.json({ run, ...status, receipts, evidence, pendingIngestionCount });
  });

  app.post("/api/admin/campaigns/:campaignId/dispatch", async context => {
    const principal = await requireCapability(context.req.raw, options, "campaign.manage");
    const body = parseObject(await readJson(context.req.raw, maxRequestBytes), ["paused", "reason"]);
    if (typeof body.paused !== "boolean") throw new HttpError(400, "paused must be a boolean");
    if (typeof body.reason !== "string" || body.reason.trim().length < 3 || body.reason.length > 500)
      throw new HttpError(400, "reason must contain between 3 and 500 characters");
    if (!service.setCampaignDispatch) throw new HttpError(501, "campaign dispatch controls are unavailable in this service");
    try {
      return context.json(await service.setCampaignDispatch({ campaignId: context.req.param("campaignId"), paused: body.paused,
        reason: body.reason.trim(), actorAccountId: principal.accountId }));
    } catch (error) {
      if (error instanceof RangeError) throw new HttpError(404, error.message);
      if (error instanceof TypeError) throw new HttpError(400, error.message);
      throw error;
    }
  });
  app.post("/api/admin/campaigns/:campaignId/ready-range-target", async context => {
    const principal = await requireCapability(context.req.raw, options, "campaign.manage");
    const body = parseObject(await readJson(context.req.raw, maxRequestBytes), ["target", "expectedVersion", "reason"]);
    if (typeof body.target !== "number" || !Number.isSafeInteger(body.target)) throw new HttpError(400, "target must be an integer");
    if (typeof body.expectedVersion !== "number" || !Number.isSafeInteger(body.expectedVersion)) throw new HttpError(400, "expectedVersion must be an integer");
    if (typeof body.reason !== "string") throw new HttpError(400, "reason is required");
    if (!service.setReadyRangeTarget) throw new HttpError(501, "ready range inventory controls are unavailable in this service");
    try {
      return context.json(await service.setReadyRangeTarget({ campaignId: context.req.param("campaignId"), target: body.target,
        expectedVersion: body.expectedVersion, reason: body.reason,
        actorAccountId: principal.accountId }));
    } catch (error) {
      if (error instanceof RangeError) throw new HttpError(error.message.includes("changed since") ? 409 : error.message.includes("does not exist") ? 404 : 400, error.message);
      if (error instanceof TypeError) throw new HttpError(400, error.message);
      throw error;
    }
  });
  app.get("/api/admin/campaigns/:campaignId/generalized-coverage", async context => {
    await requireCapability(context.req.raw, options, "campaign.manage");
    if (!service.generalizedCoveragePage) throw new HttpError(501, "generalized coverage reads are unavailable in this service");
    const limitText = context.req.query("limit");
    const limit = limitText === undefined ? 50 : Number(limitText);
    const cursor = context.req.query("cursor");
    if (cursor !== undefined && cursor.length > 2048) throw new HttpError(400, "cursor is too long");
    try { return context.json(service.generalizedCoveragePage(context.req.param("campaignId"), { limit, cursor })); }
    catch (error) {
      if (error instanceof RangeError || error instanceof TypeError) throw new HttpError(400, error.message);
      throw error;
    }
  });
  app.get("/api/admin/campaigns/:campaignId/generalized-coverage/:coverageId/candidates", async context => {
    await requireCapability(context.req.raw, options, "campaign.manage");
    if (!service.generalizedFamilyCandidates) throw new HttpError(501, "generalized candidate paging is unavailable in this service");
    const effectiveLength = Number(context.req.query("length"));
    const limit = context.req.query("limit") === undefined ? 50 : Number(context.req.query("limit"));
    try {
      return context.json({ items: service.generalizedFamilyCandidates({ coverageId: context.req.param("coverageId"),
        campaignId: context.req.param("campaignId"), effectiveLength, offset: context.req.query("offset"), limit }) });
    } catch (error) {
      if (error instanceof RangeError) throw new HttpError(404, error.message);
      if (error instanceof TypeError) throw new HttpError(400, error.message);
      throw error;
    }
  });
  app.post("/api/admin/campaigns/:campaignId/reset/preview", async context => {
    await requireCapability(context.req.raw, options, "campaign.reset");
    throw new HttpError(501, "campaign reset is unsupported by the local SQLite service: it has no verified backup, generation fencing, or durable resumable reset workflow");
  });
  app.post("/api/admin/campaigns/:campaignId/reset", async context => {
    await requireCapability(context.req.raw, options, "campaign.reset");
    throw new HttpError(501, "campaign reset is unsupported by the local SQLite service: it has no verified backup, generation fencing, or durable resumable reset workflow");
  });
}

async function requireCapability(request: Request, options: LocalApiOptions, capability: AdminCapability) {
  const principal = await requireAdministrator(request, options);
  await requirePrincipalCapability(principal.authorization, capability);
  return principal;
}

async function requireAdministrator(request: Request, options: LocalApiOptions) {
  const accounts = options.accountAuth?.accounts;
  if (!accounts) throw new HttpError(503, "account authorization is unavailable");
  const accountId = await accountForRequest(request, options);
  if (!accountId) throw new HttpError(401, "account sign-in required");
  let authorization: AccountAuthorization;
  try { authorization = await accounts.authorizationForAccount(accountId); }
  catch { throw new HttpError(403, "administrator access is required"); }
  if (authorization.role !== "administrator") throw new HttpError(403, "administrator access is required");
  return { accountId, authorization };
}

async function requirePrincipalCapability(authorization: AccountAuthorization, capability: AdminCapability): Promise<void> {
  if (!authorization.capabilities.includes(capability)) throw new HttpError(403, "administrator capability is required");
}

function pageLimit(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new HttpError(400, `${name} must be an integer from 1 through 100`);
  return limit;
}

function accountRow(account: AccountAuthorization | AccountAuthorizationListItem, robohashId?: string) {
  return { accountId: account.accountId, role: account.role, capabilities: account.capabilities, trustStatus: account.trustStatus,
    candidateAccess: account.candidateAccess, authorizationVersion: account.authorizationVersion,
    trustChangedAt: account.trustChangedAt, trustChangedByAccountId: account.trustChangedByAccountId, trustReason: account.trustReason,
    ...(robohashId ? { robohashId } : {}),
    ...("email" in account && account.email ? { email: account.email } : {}) };
}
