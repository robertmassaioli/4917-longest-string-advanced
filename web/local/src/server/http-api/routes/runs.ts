import { assignedPrefixWire, CANDIDATE_RANGE_SIZE, parseAssignedInterval } from "../../../../../../shared/domain.ts";
import type { RunStopCondition } from "../../../../../../coordinator/core/contracts.ts";
import type { Context } from "hono";
import type { LocalApiApp, LocalApiEnvironment, RunRouteOptions, RunRouteService } from "../types.ts";
import { HttpError, accountForRequest, guestForRequest, parseObject, readJson } from "../http.ts";

export function registerRunRoutes(app: LocalApiApp, service: RunRouteService, options: RunRouteOptions): void {
  const requireRunAccess = async (context: Context<LocalApiEnvironment>, next: () => Promise<void>): Promise<void> => {
    const guestId = await guestForRequest(context.req.raw, service);
    if (!guestId) throw new HttpError(401, "guest session required");
    if (options.accountAuth) {
      const accountId = await accountForRequest(context.req.raw, options);
      if (!accountId) throw new HttpError(401, "account sign-in required");
      const authorization = await options.accountAuth.accounts.authorizationForAccount(accountId);
      const isRequestingCandidates = context.req.method === "POST" && /^\/api\/runs\/[^/]+\/lease$/.test(context.req.path);
      if (isRequestingCandidates && authorization.candidateAccess === "blocked")
        throw new HttpError(403, "this account is not allowed to receive candidates");
      if (!await options.accountAuth.accounts.canReadGuestHistory({ kind: "account", accountId }, guestId))
        throw new HttpError(403, "guest session is not linked to the signed-in account");
    }
    context.set("guestId", guestId);
    await next();
  };
  app.use("/api/runs", requireRunAccess);
  app.use("/api/runs/*", requireRunAccess);

  app.post("/api/runs", async context => {
    const guestId = context.get("guestId");
    const body = parseObject(await readJson(context.req.raw, options.maxRequestBytes), ["campaignId"], ["candidateAllowance", "stopCondition"]);
    if (typeof body.campaignId !== "string" ||
        (body.candidateAllowance !== undefined && typeof body.candidateAllowance !== "string")) {
      throw new HttpError(400, "campaignId must be a string and candidateAllowance must be an optional string");
    }
    if (options.campaigns && !options.campaigns.some(campaign => campaign.campaignId === body.campaignId)) {
      throw new HttpError(400, "campaignId is not provisioned by this runtime");
    }
    const stopCondition = parseStopCondition(body.stopCondition);
    const run = await service.createRun({
      runId: options.idFactory(), guestId, campaignId: body.campaignId,
      candidateAllowance: body.candidateAllowance, stopCondition,
    });
    return context.json({ run }, 201);
  });

  app.get("/api/runs/:runId/evidence/:submissionId/winners", async context => {
    const runId = context.req.param("runId");
    const submissionId = context.req.param("submissionId");
    const run = await service.getRun(runId);
    if (!run || run.guestId !== context.get("guestId")) throw new HttpError(404, "run not found");
    const limitValue = context.req.query("limit");
    const limit = limitValue === undefined ? undefined : Number(limitValue);
    return context.json(await service.listEvidenceWinners(runId, submissionId, {
      limit, cursor: context.req.query("cursor"),
    }));
  });

  app.get("/api/runs/:runId", async context => {
    const runId = context.req.param("runId");
    const run = await ownedRun(context, service, runId);
    const [status, receipts, evidence, pendingIngestionCount] = await Promise.all([
      service.runStatus(runId, { limit: queryNumber(context.req.query("limit")), cursor: context.req.query("cursor") }),
      service.listRunReceipts(runId, { limit: queryNumber(context.req.query("receiptLimit")), cursor: context.req.query("receiptCursor") }),
      service.listRunEvidence(runId, { limit: queryNumber(context.req.query("evidenceLimit")), cursor: context.req.query("evidenceCursor") }),
      service.pendingIngestionCount(runId),
    ]);
    return context.json({ run, ...status, receipts, evidence, pendingIngestionCount });
  });

  app.post("/api/runs/:runId/:action", async context => {
    const runId = context.req.param("runId");
    await ownedRun(context, service, runId);
    const action = context.req.param("action");
    if (action === "pause" || action === "resume" || action === "stop") {
      parseObject(await readJson(context.req.raw, options.maxRequestBytes), []);
      const updated = action === "pause" ? await service.pauseRun(runId)
        : action === "resume" ? await service.resumeRun(runId) : await service.stopRun(runId);
      return context.json({ run: updated });
    }

    if (action === "lease") {
      const body = parseObject(await readJson(context.req.raw, options.maxRequestBytes), ["requestedRanges"]);
      const requestId = context.req.header("Idempotency-Key");
      if (!requestId) throw new HttpError(400, "Idempotency-Key header is required");
      if (typeof body.requestedRanges !== "number" || !Number.isSafeInteger(body.requestedRanges) || body.requestedRanges < 1 || body.requestedRanges > 10)
        throw new HttpError(400, "requestedRanges must be an integer between 1 and 10");
      const outcome = await service.leaseOutcome({
        runId,
        requestId,
        requestedRanges: body.requestedRanges,
        requestedCandidates: CANDIDATE_RANGE_SIZE.toString(),
        leaseDurationMs: options.leaseDurationMs,
        maxOutstandingUnits: options.maxOutstandingUnits,
        maxOutstandingCandidates: options.maxOutstandingCandidates.toString(),
      });
      if (outcome.status === "leased") {
        const { assignment, ...batch } = outcome;
        return context.json({ ...batch, assignments: (outcome.assignments ?? [assignment]).map(assignedPrefixWire) });
      }
      return context.json(outcome);
    }

    if (action === "renew") {
      const body = parseObject(await readJson(context.req.raw, options.maxRequestBytes), ["requestId", "assignment"]);
      if (typeof body.requestId !== "string") throw new HttpError(400, "requestId must be a string");
      const assignment = parseAssignedInterval(body.assignment);
      if (assignment.runId !== runId) throw new HttpError(409, "renewal does not belong to this run");
      const outcome = await service.renewLease({ runId, requestId: body.requestId, assignment, leaseDurationMs: options.leaseDurationMs });
      return context.json(outcome.status === "renewed" ? { ...outcome, assignment: assignedPrefixWire(outcome.assignment) } : outcome);
    }

    if (action === "results") {
      const body = parseObject(await readJson(context.req.raw, options.maxRequestBytes), ["submissionId", "assignment", "result", "contentHash"]);
      if (typeof body.submissionId !== "string" || typeof body.contentHash !== "string") {
        throw new HttpError(400, "submissionId and contentHash must be strings");
      }
      const assignment = parseAssignedInterval(body.assignment);
      if (assignment.runId !== runId) throw new HttpError(409, "submission does not belong to this run");
      const receipt = await service.submit({
        submissionId: body.submissionId, assignment, result: body.result, contentHash: body.contentHash,
      });
      return context.json({ receipt }, 202);
    }
    throw new HttpError(404, "route not found");
  });
}

function parseStopCondition(value: unknown): RunStopCondition | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value) || typeof (value as { kind?: unknown }).kind !== "string") {
    throw new HttpError(400, "stopCondition must be a tagged object");
  }
  const kind = (value as { kind: string }).kind;
  if (kind === "manual" || kind === "count") {
    parseObject(value, ["kind"]);
    return { kind };
  }
  if (kind === "duration") {
    const config = parseObject(value, ["kind", "durationMs"]);
    if (typeof config.durationMs !== "number") throw new HttpError(400, "durationMs must be a number");
    return { kind, durationMs: config.durationMs };
  }
  if (kind === "deadline") {
    const config = parseObject(value, ["kind", "deadlineAt"]);
    if (typeof config.deadlineAt !== "string") throw new HttpError(400, "deadlineAt must be a string");
    return { kind, deadlineAt: config.deadlineAt };
  }
  throw new HttpError(400, "stopCondition.kind must be manual, count, duration, or deadline");
}

async function ownedRun(context: Context<LocalApiEnvironment>, service: RunRouteService, runId: string) {
  const run = await service.getRun(runId);
  if (!run || run.guestId !== context.get("guestId")) throw new HttpError(404, "run not found");
  return run;
}

function queryNumber(value: string | undefined): number | undefined {
  return value === undefined ? undefined : Number(value);
}
