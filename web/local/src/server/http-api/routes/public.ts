import type { LocalApiApp, LocalApiOptions } from "../types.ts";
import { accountForRequest, HttpError, cookieToken, parseObject, readJson } from "../http.ts";
import { accountSessionTokenHash } from "../../../../../../shared/account-login.ts";
import type { ApplicationPort } from "../../../../../../coordinator/core/application-port.ts";
import type { Campaign } from "../../../../../../coordinator/core/contracts.ts";
import { CANDIDATE_RANGE_LEASE_DURATION_MS } from "../../../../../../shared/domain.ts";

export function registerPublicRoutes(app: LocalApiApp, service: ApplicationPort & { listCampaigns?: () => Campaign[] | Promise<Campaign[]> },
  options: LocalApiOptions, maxOutstandingUnits: number, maxOutstandingCandidates: bigint): void {
  app.get("/api/leaderboard/contributions", async context => {
    if (!options.contributions) throw new HttpError(503, "contribution snapshot is unavailable");
    const limit = boundedLimit(context.req.query("limit"), 100, 500, "limit must be an integer from 1 through 500");
    try {
      return context.json(await options.contributions.readSnapshot(limit) ?? { refreshedAtMs: 0, rows: [] });
    } catch {
      throw new HttpError(503, "contribution snapshot is temporarily unavailable");
    }
  });

  app.get("/api/leaderboard/winners", async context => {
    if (!options.contributions || !options.winnerReads) throw new HttpError(503, "validated winner examples are unavailable");
    const limit = boundedLimit(context.req.query("limit"), 20, 20, "limit must be an integer from 1 through 20");
    try {
      const projection = options.contributions.readSnapshotWithMembership?.(20);
      const snapshot = projection?.snapshot ?? await options.contributions.readSnapshot(20);
      const memberships = projection?.memberships ?? options.contributions.readSnapshotMembership?.(20) ?? [];
      return context.json({ refreshedAtMs: snapshot?.refreshedAtMs ?? 0,
        rows: snapshot && memberships.length ? options.winnerReads.readPublic(memberships, limit) : [] });
    } catch {
      throw new HttpError(503, "validated winner examples are temporarily unavailable");
    }
  });

  app.get("/api/account/winners", async context => {
    if (!options.accountAuth || !options.winnerReads) throw new HttpError(503, "personal winners are unavailable");
    const accountToken = cookieToken(context.req.raw, "p18_account");
    const accountId = (accountToken
      ? await options.accountAuth.accounts.accountForSession(accountSessionTokenHash(accountToken))
      : undefined) ?? (options.emailAuth ? await options.emailAuth.accountForRequest(context.req.raw.headers) : undefined);
    if (!accountId) throw new HttpError(401, "account sign-in required");
    try { return context.json({ rows: options.winnerReads.readAccount(accountId, 16) }); }
    catch { throw new HttpError(503, "personal winners are temporarily unavailable"); }
  });

  app.post("/api/account/alias", async context => {
    if (!options.contributions?.setAlias || !options.contributions.readAlias)
      throw new HttpError(503, "alias editing is unavailable");
    const accountId = await accountForRequest(context.req.raw, options);
    if (!accountId) throw new HttpError(401, "account sign-in required");
    const body = parseObject(await readJson(context.req.raw, options.maxRequestBytes ?? 16 * 1024), ["alias", "optedIn"]);
    if (body.alias !== null && typeof body.alias !== "string") throw new HttpError(400, "alias must be text or null");
    if (typeof body.optedIn !== "boolean") throw new HttpError(400, "optedIn must be a boolean");
    if (body.alias === null && body.optedIn) throw new HttpError(400, "an empty alias cannot be shown on the leaderboard");
    try {
      await options.contributions.setAlias(accountId, body.alias as string | null, body.optedIn);
    } catch (error) {
      if (error instanceof RangeError) throw new HttpError(409, error.message);
      throw error;
    }
    const alias = await options.contributions.readAlias(accountId);
    return context.json({ alias: alias.alias, aliasSelected: alias.alias !== null && alias.optedIn && !alias.deleted });
  });

  app.get("/api/config", context => context.json({ maxLeaseDurationMs: CANDIDATE_RANGE_LEASE_DURATION_MS, maxOutstandingUnits,
    maxOutstandingCandidates: maxOutstandingCandidates.toString() }));

  app.get("/api/campaigns", async context => context.json({
    items: options.campaigns ?? (service.listCampaigns ? await service.listCampaigns() : []),
  }));
}

function boundedLimit(value: string | undefined, defaultValue: number, max: number, error: string): number {
  if (value === undefined) return defaultValue;
  if (!/^[1-9][0-9]*$/.test(value)) throw new HttpError(400, error);
  return Math.min(Number(value), max);
}
