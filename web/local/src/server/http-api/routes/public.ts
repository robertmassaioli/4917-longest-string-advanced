import type { LocalApiApp, LocalApiOptions } from "../types.ts";
import { accountForRequest, HttpError, cookieToken } from "../http.ts";
import { accountSessionTokenHash } from "../../../../../../shared/account-login.ts";
import type { ApplicationPort } from "../../../../../../coordinator/core/application-port.ts";
import type { Campaign } from "../../../../../../coordinator/core/contracts.ts";
import { CANDIDATE_RANGE_LEASE_DURATION_MS } from "../../../../../../shared/domain.ts";
import Protobuf from "../../../../../../shared/generated/proto/longest_string/v1/transport_pb.js";
import { protobufResponse } from "../../../../../../shared/protobuf.ts";
import { decodeProtobufRequest } from "../../../../../../shared/protobuf.ts";
const { CampaignListResponse, Campaign: ProtoCampaign, Evaluator: ProtoEvaluator, ConfigurationResponse,
  ContributionLeaderboardResponse, ContributionRow, ContributionTotals, WinnerLeaderboardResponse,
  PersonalWinnersResponse, ValidatedWinner, CandidateRange, CurrentWinnerLeaderboardResponse,
  ProgramLengthWinners, CurrentWinningProgram, WinnerContributor, SetAliasRequest, SetAliasResponse,
  ContributorProfileResponse, ProfileWeek, ProfileRangeStatus, ProfileFind, ActivityRecency,
  SetProfileVisibilityRequest, SetProfileVisibilityResponse } = Protobuf;

const ROBOHASH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RECENCY = { today: ActivityRecency.ACTIVITY_RECENCY_TODAY, "this-week": ActivityRecency.ACTIVITY_RECENCY_THIS_WEEK,
  "this-month": ActivityRecency.ACTIVITY_RECENCY_THIS_MONTH, earlier: ActivityRecency.ACTIVITY_RECENCY_EARLIER,
  none: ActivityRecency.ACTIVITY_RECENCY_UNSPECIFIED } as const;

/** A fixed-window limiter for unauthenticated, ID-keyed reads (Proposal 045, Q9). */
export function createClientRateLimiter(limitPerWindow: number, windowMs = 60_000, now: () => number = Date.now) {
  if (!Number.isSafeInteger(limitPerWindow) || limitPerWindow <= 0) throw new RangeError("rate limit must be a positive integer");
  const windows = new Map<string, { startedAtMs: number; count: number }>();
  return (client: string): boolean => {
    const at = now();
    if (windows.size > 10_000) for (const [key, value] of windows) if (at - value.startedAtMs >= windowMs) windows.delete(key);
    const current = windows.get(client);
    if (!current || at - current.startedAtMs >= windowMs) { windows.set(client, { startedAtMs: at, count: 1 }); return true; }
    current.count += 1;
    return current.count <= limitPerWindow;
  };
}

/**
 * The server binds loopback only, so a forwarded client address can come only
 * from the trusted tunnel that the public origin names.
 */
function clientKey(request: Request, socketAddress: string | undefined, publicOrigin?: string): string {
  if (publicOrigin && request.headers.get("x-forwarded-proto") === "https") {
    const forwarded = request.headers.get("cf-connecting-ip") ?? request.headers.get("x-forwarded-for")?.split(",", 1)[0];
    if (forwarded?.trim()) return forwarded.trim();
  }
  return socketAddress ?? "unknown";
}

export function registerPublicRoutes(app: LocalApiApp, service: ApplicationPort & { listCampaigns?: () => Campaign[] | Promise<Campaign[]> },
  options: LocalApiOptions, maxOutstandingUnits: number, maxOutstandingCandidates: bigint): void {
  app.get("/api/account/contributions", async context => {
    const accountId = await accountForRequest(context.req.raw, options);
    if (!accountId) throw new HttpError(401, "account sign-in required");
    const summaryService = service as typeof service & {
      accountContributionSummary?: (accountId: string, campaignId: string) => unknown | Promise<unknown>;
    };
    if (!summaryService.accountContributionSummary) throw new HttpError(503, "account contribution details are unavailable");
    const campaigns = options.campaigns ?? (service.listCampaigns ? await service.listCampaigns() : []);
    try {
      const summaries = await Promise.all(campaigns.map(async campaign => ({ campaignId: campaign.campaignId,
        ...(await summaryService.accountContributionSummary!(accountId, campaign.campaignId) as object) })));
      return context.json({ campaigns: summaries });
    } catch {
      throw new HttpError(503, "account contribution details are temporarily unavailable");
    }
  });

  app.get("/api/v1/leaderboard/contributions", async context => {
    if (!options.contributions) throw new HttpError(503, "contribution snapshot is unavailable");
    const limit = boundedLimit(context.req.query("limit"), 100, 500, "limit must be an integer from 1 through 500");
    try {
      const snapshot = await options.contributions.readSnapshot(limit) ?? { refreshedAtMs: 0, rows: [] };
      const response = new ContributionLeaderboardResponse().setRefreshedAtMs(String(snapshot.refreshedAtMs));
      for (const row of snapshot.rows) response.addRows(new ContributionRow().setRank(row.rank).setAlias(row.alias)
        .setAliasSelected(row.aliasSelected).setRobohashId(row.robohashId)
        .setLifetime(new ContributionTotals().setSearch(row.lifetime.search).setValidation(row.lifetime.validation).setTotal(row.lifetime.total))
        .setLast30Days(new ContributionTotals().setSearch(row.last30Days.search).setValidation(row.last30Days.validation).setTotal(row.last30Days.total)));
      return protobufResponse(response);
    } catch {
      throw new HttpError(503, "contribution snapshot is temporarily unavailable");
    }
  });

  app.get("/api/v1/leaderboard/winners", async context => {
    if (!options.contributions || !options.winnerReads) throw new HttpError(503, "validated winner examples are unavailable");
    const limit = boundedLimit(context.req.query("limit"), 20, 20, "limit must be an integer from 1 through 20");
    try {
      const projection = options.contributions.readSnapshotWithMembership?.(20);
      const snapshot = projection?.snapshot ?? await options.contributions.readSnapshot(20);
      const memberships = projection?.memberships ?? options.contributions.readSnapshotMembership?.(20) ?? [];
      const response = new WinnerLeaderboardResponse().setRefreshedAtMs(String(snapshot?.refreshedAtMs ?? 0));
      for (const winner of snapshot && memberships.length ? options.winnerReads.readPublic(memberships, limit) : [])
        response.addRows(encodeWinner(winner));
      return protobufResponse(response);
    } catch {
      throw new HttpError(503, "validated winner examples are temporarily unavailable");
    }
  });

  app.get("/api/v1/leaderboard/current-winners", async context => {
    if (!options.winnerReads) throw new HttpError(503, "current winners are unavailable");
    try {
      const campaigns = options.campaigns ?? (service.listCampaigns ? await service.listCampaigns() : []);
      const response = new CurrentWinnerLeaderboardResponse();
      for (const lengthGroup of options.winnerReads.readCurrentWinners(campaigns)) {
        const encodedLength = new ProgramLengthWinners().setProgramLength(lengthGroup.programLength)
          .setTiedPrograms(String(lengthGroup.tiedPrograms ?? lengthGroup.winners.length));
        for (const winner of lengthGroup.winners) {
          const encodedWinner = new CurrentWinningProgram().setProgram(winner.program)
            .setCandidateId(winner.candidateId).setOutputLength(winner.outputLength)
            .setSemanticsRevision(winner.semanticsRevision)
            .setCandidateRange(new CandidateRange().setStartId(winner.candidateRange.startId).setEndId(winner.candidateRange.endId));
          for (const contributor of winner.contributors) encodedWinner.addContributors(new WinnerContributor()
            .setAlias(contributor.alias).setAliasSelected(contributor.aliasSelected).setRobohashId(contributor.robohashId));
          encodedLength.addWinners(encodedWinner);
        }
        response.addLengths(encodedLength);
      }
      response.setReadAtMs(String(Date.now()));
      return protobufResponse(response);
    } catch {
      throw new HttpError(503, "current winners are temporarily unavailable");
    }
  });

  app.get("/api/v1/account/winners", async context => {
    if (!options.accountAuth || !options.winnerReads) throw new HttpError(503, "personal winners are unavailable");
    const accountToken = cookieToken(context.req.raw, "p18_account");
    const accountId = (accountToken
      ? await options.accountAuth.accounts.accountForSession(accountSessionTokenHash(accountToken))
      : undefined) ?? (options.emailAuth ? await options.emailAuth.accountForRequest(context.req.raw.headers) : undefined);
    if (!accountId) throw new HttpError(401, "account sign-in required");
    try {
      const response = new PersonalWinnersResponse();
      for (const winner of options.winnerReads.readAccount(accountId, 16)) response.addRows(encodeWinner(winner));
      return protobufResponse(response);
    }
    catch { throw new HttpError(503, "personal winners are temporarily unavailable"); }
  });

  app.post("/api/v1/account/alias", async context => {
    if (!options.contributions?.setAlias || !options.contributions.readAlias)
      throw new HttpError(503, "alias editing is unavailable");
    const accountId = await accountForRequest(context.req.raw, options);
    if (!accountId) throw new HttpError(401, "account sign-in required");
    const body = await decodeProtobufRequest(context.req.raw, options.maxRequestBytes ?? 16 * 1024, SetAliasRequest);
    const aliasValue = body.hasAlias() ? body.getAlias() : null;
    const optedIn = body.getOptedIn();
    if (body.hasAlias() && typeof aliasValue !== "string") throw new HttpError(400, "alias must be text or null");
    if (aliasValue === null && optedIn) throw new HttpError(400, "an empty alias cannot be shown on the leaderboard");
    try {
      await options.contributions.setAlias(accountId, aliasValue, optedIn);
    } catch (error) {
      if (error instanceof RangeError) throw new HttpError(409, error.message);
      throw error;
    }
    const alias = await options.contributions.readAlias(accountId);
    const response = new SetAliasResponse().setAliasSelected(alias.alias !== null && alias.optedIn && !alias.deleted);
    if (alias.alias !== null) response.setAlias(alias.alias);
    return protobufResponse(response);
  });

  const allowProfileRead = createClientRateLimiter(options.profileReadsPerMinute ?? 120);
  app.get("/api/v1/contributors/:robohashId/profile", async context => {
    context.header("X-Robots-Tag", "noindex, nofollow");
    if (!options.profiles) throw new HttpError(503, "contributor profiles are unavailable");
    const robohashId = context.req.param("robohashId");
    if (!ROBOHASH_ID.test(robohashId)) throw new HttpError(400, "contributor ID must be a UUID");
    if (!allowProfileRead(clientKey(context.req.raw, context.env.incoming.socket.remoteAddress, options.publicOrigin)))
      throw new HttpError(429, "too many profile requests; please wait a minute and try again");
    // The session is read only to recognize the owner. It never changes what
    // anyone else is shown.
    const viewer = await accountForRequest(context.req.raw, options);
    const profile = options.profiles.readContributorProfile(robohashId.toLowerCase(), viewer);
    if (profile.kind === "not-found") throw new HttpError(404, "profile not found");
    if (profile.kind === "private") {
      const response = protobufResponse(new ContributorProfileResponse().setRobohashId(profile.robohashId).setIsPrivate(true));
      response.headers.set("X-Robots-Tag", "noindex, nofollow");
      return response;
    }
    if (profile.kind === "not-ready") throw new HttpError(503, "contributor profiles are not ready yet");
    const totals = (value: { search: string; validation: string; total: string }) =>
      new ContributionTotals().setSearch(value.search).setValidation(value.validation).setTotal(value.total);
    const response = new ContributorProfileResponse().setSnapshotRefreshedAtMs(String(profile.refreshedAtMs))
      .setRobohashId(profile.robohashId).setAlias(profile.alias ?? "").setOwnerViewOfPrivate(profile.ownerViewOfPrivate)
      .setRanked(profile.ranked).setLifetimeRank(profile.lifetimeRank).setRankedContributors(profile.rankedContributors)
      .setLifetime(totals(profile.lifetime)).setLast30Days(totals(profile.last30Days))
      .setRanges(new ProfileRangeStatus().setValidated(String(profile.ranges.validated)).setBeingChecked(String(profile.ranges.beingChecked))
        .setUnderReview(String(profile.ranges.underReview)).setNotAccepted(String(profile.ranges.notAccepted)))
      .setRecency(RECENCY[profile.recency]);
    if (profile.firstActiveYearMonth !== null) response.setFirstActiveYearMonth(profile.firstActiveYearMonth);
    for (const week of profile.weekly) response.addWeekly(new ProfileWeek().setWeekStartDay(week.weekStartDay).setCredit(totals(week)).setRanges(week.ranges));
    const campaigns = options.campaigns ?? (service.listCampaigns ? await service.listCampaigns() : []);
    const finds = options.winnerReads?.readProfileFinds?.(profile.accountId, campaigns) ?? [];
    for (const find of finds) response.addFinds(new ProfileFind().setProgramLength(find.programLength).setProgram(find.program)
      .setCandidateId(find.candidateId).setOutputLength(find.outputLength).setSemanticsRevision(find.semanticsRevision)
      .setCandidateRange(new CandidateRange().setStartId(find.candidateRange.startId).setEndId(find.candidateRange.endId))
      .setCurrentWinner(find.currentWinner).setSharedWithOthers(find.sharedWithOthers));
    response.setCurrentWinnerCount(finds.filter(find => find.currentWinner).length);
    const encoded = protobufResponse(response);
    encoded.headers.set("X-Robots-Tag", "noindex, nofollow");
    return encoded;
  });

  app.post("/api/v1/account/profile-visibility", async context => {
    if (!options.profiles) throw new HttpError(503, "profile settings are unavailable");
    const accountId = await accountForRequest(context.req.raw, options);
    if (!accountId) throw new HttpError(401, "account sign-in required");
    const body = await decodeProtobufRequest(context.req.raw, options.maxRequestBytes ?? 16 * 1024, SetProfileVisibilityRequest);
    options.profiles.setProfilePrivate(accountId, body.getMakePrivate());
    return protobufResponse(new SetProfileVisibilityResponse().setProfilePrivate(options.profiles.readEffectiveProfilePrivate(accountId)));
  });

  app.get("/api/v1/config", context => protobufResponse(new ConfigurationResponse()
    .setMaxLeaseDurationMs(String(CANDIDATE_RANGE_LEASE_DURATION_MS))
    .setMaxOutstandingUnits(maxOutstandingUnits)
    .setMaxOutstandingCandidates(maxOutstandingCandidates.toString())));

  app.get("/api/v1/campaigns", async context => {
    const campaigns = options.campaigns ?? (service.listCampaigns ? await service.listCampaigns() : []);
    const response = new CampaignListResponse();
    for (const campaign of campaigns) response.addItems(new ProtoCampaign()
      .setCampaignId(campaign.campaignId)
      .setLength(campaign.length)
      .setEvaluator(new ProtoEvaluator().setSemanticsRevision(campaign.evaluator.semanticsRevision)
        .setBuildId(campaign.evaluator.buildId)));
    return protobufResponse(response);
  });
}

function encodeWinner(winner: {
  programLength: number; program: string; candidateId: string; outputLength: string; semanticsRevision: string;
  candidateRange: { startId: string; endId: string };
  alias?: string; aliasSelected?: boolean; robohashId?: string; contributionRank?: number;
}): InstanceType<typeof ValidatedWinner> {
  const response = new ValidatedWinner().setProgramLength(winner.programLength).setProgram(winner.program)
    .setCandidateId(winner.candidateId).setOutputLength(winner.outputLength).setSemanticsRevision(winner.semanticsRevision)
    .setCandidateRange(new CandidateRange().setStartId(winner.candidateRange.startId).setEndId(winner.candidateRange.endId));
  if (winner.alias !== undefined) response.setAlias(winner.alias);
  if (winner.aliasSelected !== undefined) response.setAliasSelected(winner.aliasSelected);
  if (winner.robohashId !== undefined) response.setRobohashId(winner.robohashId);
  if (winner.contributionRank !== undefined) response.setContributionRank(winner.contributionRank);
  return response;
}

function boundedLimit(value: string | undefined, defaultValue: number, max: number, error: string): number {
  if (value === undefined) return defaultValue;
  if (!/^[1-9][0-9]*$/.test(value)) throw new HttpError(400, error);
  return Math.min(Number(value), max);
}
