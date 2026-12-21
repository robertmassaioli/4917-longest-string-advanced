import { runDeviceDetection, runSpeedTest } from "./device-detection-controller.js";
import { encodeErrorDiagnostic } from "./error-diagnostic.js";
import { parseProgram } from "./program-emulator.js";
import { loadLastDeviceCheck, loadLastSpeedTest, saveLastDeviceCheck, saveLastSpeedTest } from "../../../speed-test-storage.js";
import { AccountSessionResponse, ApiError, CampaignListResponse, ContributionLeaderboardResponse, ContributorProfileResponse,
  CurrentWinnerLeaderboardResponse, PersonalWinnersResponse, SetAliasRequest, SetAliasResponse,
  SetProfileVisibilityRequest, SetProfileVisibilityResponse, WinnerLeaderboardResponse } from "../../../protobuf-api.js";
import { readSavedRunConfiguration, saveRunConfiguration } from "../../../run-configuration-storage.js";
import { parseJsonApiResponse } from "./api-response-log.js";

const ROBOHASH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROFILE_WEEKS = 26;
const RECENCY = ["none", "today", "this-week", "this-month", "earlier"];

/**
 * Validate a contributor profile response (Proposal 045). Any violation is an
 * error state rather than a partly rendered profile.
 */
export function validateContributorProfile(body, requestedRobohashId) {
  const decimal = value => typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value);
  const signedDecimal = value => typeof value === "string" && /^(0|-?[1-9][0-9]*)$/.test(value);
  const count = value => Number.isSafeInteger(value) && value >= 0;
  const totals = value => value && signedDecimal(value.search) && signedDecimal(value.validation) && signedDecimal(value.total);
  if (!body || typeof body.robohashId !== "string" || !ROBOHASH_ID.test(body.robohashId) ||
      body.robohashId.toLowerCase() !== String(requestedRobohashId).toLowerCase()) return null;
  if (body.isPrivate === true) return { kind: "private", robohashId: body.robohashId };
  if (typeof body.alias !== "string" || body.alias.length > 40 || /[<>\u0000-\u001f]/.test(body.alias) ||
      !decimal(body.snapshotRefreshedAtMs) || typeof body.ranked !== "boolean" || typeof body.ownerViewOfPrivate !== "boolean" ||
      !count(body.lifetimeRank) || !count(body.rankedContributors) || (body.ranked && (body.lifetimeRank < 1 || body.lifetimeRank > body.rankedContributors)) ||
      !totals(body.lifetime) || !totals(body.last30Days) ||
      !body.ranges || !["validated", "beingChecked", "underReview", "notAccepted"].every(key => decimal(body.ranges[key])) ||
      !Number.isInteger(body.recency) || body.recency < 0 || body.recency >= RECENCY.length ||
      (body.firstActiveYearMonth !== undefined && body.firstActiveYearMonth !== 0 &&
        (!Number.isInteger(body.firstActiveYearMonth) || body.firstActiveYearMonth < 197001 || body.firstActiveYearMonth > 999912 ||
          body.firstActiveYearMonth % 100 < 1 || body.firstActiveYearMonth % 100 > 12)) ||
      !Array.isArray(body.weeklyList) || body.weeklyList.length !== PROFILE_WEEKS ||
      !Array.isArray(body.findsList) || body.findsList.length > 16 || !count(body.currentWinnerCount)) return null;
  let previousWeek = -Infinity;
  for (const week of body.weeklyList) {
    if (!count(week?.weekStartDay) || week.weekStartDay <= previousWeek || (week.weekStartDay + 3) % 7 !== 0 ||
        !totals(week.credit) || !count(week.ranges)) return null;
    previousWeek = week.weekStartDay;
  }
  const lengths = new Set();
  const finds = [];
  for (const find of body.findsList) {
    if (!Number.isInteger(find?.programLength) || find.programLength < 1 || find.programLength > 16 || lengths.has(find.programLength) ||
        typeof find.semanticsRevision !== "string" || !find.semanticsRevision || find.semanticsRevision.length > 128 ||
        !decimal(find.candidateId) || !decimal(find.outputLength) || !decimal(find.candidateRange?.startId) || !decimal(find.candidateRange?.endId) ||
        BigInt(find.candidateRange.startId) >= BigInt(find.candidateRange.endId) || BigInt(find.candidateId) < BigInt(find.candidateRange.startId) ||
        BigInt(find.candidateId) >= BigInt(find.candidateRange.endId) || typeof find.currentWinner !== "boolean" || !count(find.sharedWithOthers)) return null;
    const program = parseProgram(find.program);
    if (program.error || program.length !== find.programLength) return null;
    lengths.add(find.programLength);
    finds.push({ programLength: find.programLength, program: program.nibbles, candidateId: find.candidateId, outputLength: find.outputLength,
      semanticsRevision: find.semanticsRevision, candidateRange: { startId: find.candidateRange.startId, endId: find.candidateRange.endId },
      currentWinner: find.currentWinner, sharedWithOthers: find.sharedWithOthers });
  }
  return {
    kind: "full", robohashId: body.robohashId, alias: body.alias || null, ownerViewOfPrivate: body.ownerViewOfPrivate,
    refreshedAt: Number(body.snapshotRefreshedAtMs), ranked: body.ranked, lifetimeRank: body.lifetimeRank, rankedContributors: body.rankedContributors,
    lifetime: { search: body.lifetime.search, validation: body.lifetime.validation, total: body.lifetime.total },
    last30Days: { search: body.last30Days.search, validation: body.last30Days.validation, total: body.last30Days.total },
    ranges: { validated: body.ranges.validated, beingChecked: body.ranges.beingChecked, underReview: body.ranges.underReview, notAccepted: body.ranges.notAccepted },
    firstActiveYearMonth: body.firstActiveYearMonth || null, recency: RECENCY[body.recency],
    weekly: body.weeklyList.map(week => ({ weekStartDay: week.weekStartDay, credit: week.credit.total, ranges: week.ranges })),
    finds: finds.sort((left, right) => left.programLength - right.programLength), currentWinnerCount: body.currentWinnerCount,
  };
}

const initialState = {
  account: { state: "loading" },
  campaigns: { state: "loading", items: [] },
  leaderboard: { state: "loading", rows: [] },
  currentWinners: { state: "loading", lengths: [] },
  publicWinners: { state: "loading", rows: [] },
  personalWinners: { state: "loading", rows: [] },
  contributorProfile: { state: "idle", robohashId: null },
  device: { state: "idle", result: null, error: "" },
  speedTest: { state: "idle", result: null, error: "" },
  unsupported: false,
};

export function createSiteController({ fetchImpl = fetch, WorkerImpl = Worker, onDeviceProgress } = {}) {
  let state = structuredClone(initialState);
  const savedDeviceCheck = loadLastDeviceCheck();
  if (savedDeviceCheck) state.device = { state: "complete", result: savedDeviceCheck, error: "", restoredFromStorage: true };
  const savedSpeedTest = loadLastSpeedTest();
  if (savedSpeedTest) state.speedTest = { state: "complete", result: savedSpeedTest, error: "", progress: null,
    histories: { cpu: savedSpeedTest.cpu?.history ?? [], "cpu-multicore": savedSpeedTest.cpuMulticore?.history ?? [],
      webgpu: savedSpeedTest.gpu?.history ?? [] }, restoredFromStorage: true };
  let listeners = new Set();
  let cancelled = false;
  let deviceCheckAbort;
  let speedTestAbort;
  const notify = () => { for (const listener of listeners) listener(); };
  const update = patch => { state = { ...state, ...patch }; notify(); };
  const requestJson = async (url, init) => {
    const response = await fetchImpl(url, { credentials: "same-origin", cache: "no-store", ...init });
    const body = await parseJsonApiResponse(response, { url, method: init?.method ?? "GET" });
    if (!response.ok) {
      const error = new Error(body?.error || `Server returned ${response.status}`);
      error.status = response.status;
      error.emailAuthEnabled = body?.emailAuthEnabled === true;
      error.devMagicLinksEnabled = body?.devMagicLinksEnabled === true;
      throw error;
    }
    return { response, body };
  };
  const requestProtobuf = async (url, type, init = {}) => {
    const response = await fetchImpl(url, { credentials: "same-origin", cache: "no-store", ...init,
      headers: { Accept: "application/protobuf", ...init.headers } });
    const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.toLowerCase();
    if (contentType !== "application/protobuf") throw new Error("Server returned an invalid Protobuf response");
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!response.ok) {
      let message = `Server returned ${response.status}`;
      try { message = ApiError.deserializeBinary(bytes).getMessage() || message; } catch {}
      const error = new Error(message);
      error.status = response.status;
      throw error;
    }
    return { response, body: type.deserializeBinary(bytes).toObject() };
  };
  const loadAccount = async () => {
    try {
      const response = await fetchImpl("/api/v1/account/session", { credentials: "same-origin", cache: "no-store",
        headers: { Accept: "application/protobuf" } });
      const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.toLowerCase();
      if (contentType !== "application/protobuf") throw new Error("Server returned an invalid Protobuf response");
      const bytes = new Uint8Array(await response.arrayBuffer());
      // The unauthenticated session response is HTTP 401 but still carries an
      // AccountSessionResponse with email-auth and dev-login capability flags.
      // Decode it before interpreting the status so the login page can show
      // the appropriate sign-in options for this runtime.
      const body = AccountSessionResponse.deserializeBinary(bytes).toObject();
      if (response.status === 401 || body?.authenticated === false) return { state: "guest", emailAuthEnabled: body?.emailAuthEnabled === true,
        devMagicLinksEnabled: body?.devMagicLinksEnabled === true };
      if (!response.ok) {
        let message = `Server returned ${response.status}`;
        try { message = ApiError.deserializeBinary(bytes).getMessage() || message; } catch {}
        const error = new Error(message);
        error.status = response.status;
        throw error;
      }
      if (body?.authenticated !== true) return { state: "unavailable", error: "Unexpected account status." };
      const stats = {};
      if (typeof body.processedRanges === "string" && /^(0|[1-9][0-9]*)$/.test(body.processedRanges))
        stats.processedRanges = body.processedRanges;
      if (Array.isArray(body.bestByProgramLength)) {
        const records = body.bestByProgramLength;
        const validRecords = records.length <= 16 && records.every(record =>
          Number.isInteger(record?.programLength) && record.programLength >= 1 && record.programLength <= 16 &&
          typeof record.outputLength === "string" && /^(0|[1-9][0-9]*)$/.test(record.outputLength) &&
          typeof record.program === "string" && record.program.length > 0 &&
          typeof record.candidateRange === "string" && record.candidateRange.length > 0);
        const lengths = new Set(records.map(record => record?.programLength));
        if (validRecords && lengths.size === records.length)
          stats.bestByProgramLength = [...records].sort((left, right) => left.programLength - right.programLength);
      }
      const email = typeof body?.user?.email === "string" && body.user.email.trim() ? body.user.email.trim() : undefined;
      const name = typeof body?.user?.name === "string" && body.user.name.trim() ? body.user.name.trim() : undefined;
      const robohashId = typeof body?.robohashId === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.robohashId)
        ? body.robohashId : undefined;
      const alias = typeof body?.alias === "string" ? body.alias : "";
      return { state: "signed-in", emailAuthEnabled: body?.emailAuthEnabled === true, profilePrivate: body?.profilePrivate === true,
        devMagicLinksEnabled: body?.devMagicLinksEnabled === true,
        ...(robohashId ? { robohashId } : {}),
        alias, aliasSelected: body?.aliasSelected === true,
        ...(email ? { user: { email, ...(name ? { name } : {}) } } : {}), ...stats };
    } catch (error) {
      if (error.status === 401) return { state: "guest", emailAuthEnabled: error.emailAuthEnabled === true,
        devMagicLinksEnabled: error.devMagicLinksEnabled === true };
      return { state: "unavailable", error: "Account status is temporarily unavailable." };
    }
  };
  const loadCampaigns = async () => {
    try {
      const response = await fetchImpl("/api/v1/campaigns", { credentials: "same-origin", cache: "no-store",
        headers: { Accept: "application/protobuf" } });
      if (!response.ok) throw new Error(`Server returned ${response.status}`);
      const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.toLowerCase();
      if (contentType !== "application/protobuf") throw new Error("Server returned an invalid campaign response");
      const body = CampaignListResponse.deserializeBinary(new Uint8Array(await response.arrayBuffer())).toObject();
      const items = Array.isArray(body?.itemsList) ? body.itemsList.map(item => ({ campaignId: item.campaignId,
        length: item.length, evaluator: item.evaluator })) : [];
      return { state: items.length ? "ready" : "empty", items };
    } catch { return { state: "unavailable", items: [] }; }
  };
  const loadLeaderboard = async () => {
    try {
      const { body } = await requestProtobuf("/api/v1/leaderboard/contributions?limit=20", ContributionLeaderboardResponse);
      const exactUnits = value => typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value);
      const uuid = value => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
      const refreshedAtMs = Number(body?.refreshedAtMs);
      if (!Number.isSafeInteger(refreshedAtMs) || refreshedAtMs < 0 || !Array.isArray(body?.rowsList) ||
          !body.rowsList.every(row => Number.isSafeInteger(row?.rank) && row.rank > 0 && typeof row.alias === "string" &&
            typeof row.aliasSelected === "boolean" && uuid(row.robohashId) &&
            exactUnits(row?.lifetime?.search) && exactUnits(row?.lifetime?.validation) && exactUnits(row?.lifetime?.total) &&
            exactUnits(row?.last30Days?.total) &&
            (row.processedRanges === undefined || exactUnits(row.processedRanges)) &&
            (row.maxProgramLength === undefined || (Number.isInteger(row.maxProgramLength) && row.maxProgramLength >= 1 && row.maxProgramLength <= 16))))
        throw new Error("Invalid leaderboard response");
      const rows = body.rowsList.map(row => ({ ...row, last30Days: row.last30Days }));
      if (refreshedAtMs === 0 && rows.length === 0) return { state: "not-ready", rows: [] };
      return { state: rows.length ? "ready" : "empty", rows, refreshedAt: refreshedAtMs };
    } catch { return { state: "error", rows: [] }; }
  };
  const validateWinners = (rows, { publicRecords, limit }) => {
    const decimal = value => typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value);
    const uuid = value => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
    if (!Array.isArray(rows) || rows.length > limit) return null;
    const identities = new Set();
    const valid = rows.map(record => {
      if ((publicRecords && (typeof record?.alias !== "string" || !record.alias.trim() || record.alias.length > 40 || /[<>\u0000-\u001f]/.test(record.alias) ||
            typeof record.aliasSelected !== "boolean" || !uuid(record.robohashId) || !Number.isSafeInteger(record.contributionRank) || record.contributionRank < 1)) ||
          !Number.isInteger(record?.programLength) || record.programLength < 1 || record.programLength > 16 ||
          typeof record.semanticsRevision !== "string" || !record.semanticsRevision || record.semanticsRevision.length > 128 || !decimal(record.candidateId) || !decimal(record.outputLength) ||
          typeof record.candidateRange?.startId !== "string" || typeof record.candidateRange?.endId !== "string" || !decimal(record.candidateRange.startId) || !decimal(record.candidateRange.endId) ||
          BigInt(record.candidateRange.startId) >= BigInt(record.candidateRange.endId) || BigInt(record.candidateId) < BigInt(record.candidateRange.startId) || BigInt(record.candidateId) >= BigInt(record.candidateRange.endId)) return null;
      const program = parseProgram(record.program);
      if (program.error || program.length !== record.programLength) return null;
      const identity = publicRecords ? `${record.robohashId}\0${record.programLength}` : String(record.programLength);
      if (identities.has(identity)) return null;
      identities.add(identity);
      return { ...record, program: program.nibbles, candidateRange: { startId: record.candidateRange.startId, endId: record.candidateRange.endId } };
    });
    return valid.every(Boolean) ? valid : null;
  };
  const loadPublicWinners = async () => {
    try {
      const { body } = await requestProtobuf("/api/v1/leaderboard/winners?limit=20", WinnerLeaderboardResponse);
      const refreshedAtMs = Number(body?.refreshedAtMs);
      if (!Number.isSafeInteger(refreshedAtMs) || refreshedAtMs < 0) throw new Error("Invalid winner snapshot");
      const rows = validateWinners(body.rowsList, { publicRecords: true, limit: 20 });
      if (!rows) throw new Error("Invalid public winner records");
      return { state: refreshedAtMs === 0 ? "not-ready" : rows.length ? "ready" : "empty", rows, refreshedAt: refreshedAtMs };
    } catch (error) { return { state: error.status === 404 || error.status === 503 ? "not-ready" : "error", rows: [] }; }
  };
  const loadCurrentWinners = async () => {
    try {
      const { body } = await requestProtobuf("/api/v1/leaderboard/current-winners", CurrentWinnerLeaderboardResponse);
      const readAtMs = Number(body?.readAtMs);
      const groups = body?.lengthsList;
      if (!Number.isSafeInteger(readAtMs) || readAtMs <= 0 || !Array.isArray(groups) || groups.length > 16) throw new Error("Invalid current winner response");
      const seenLengths = new Set();
      const lengths = groups.map(group => {
        if (!Number.isInteger(group?.programLength) || group.programLength < 1 || group.programLength > 16 ||
            seenLengths.has(group.programLength) || !Array.isArray(group.winnersList) || group.winnersList.length === 0)
          throw new Error("Invalid current winner length group");
        seenLengths.add(group.programLength);
        const seenPrograms = new Set();
        const winners = group.winnersList.map(record => {
          const decimal = value => typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value);
          const uuid = value => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
          if (typeof record?.semanticsRevision !== "string" || !record.semanticsRevision || record.semanticsRevision.length > 128 ||
              !decimal(record.candidateId) || !decimal(record.outputLength) ||
              typeof record.candidateRange?.startId !== "string" || typeof record.candidateRange?.endId !== "string" ||
              !decimal(record.candidateRange.startId) || !decimal(record.candidateRange.endId) ||
              BigInt(record.candidateRange.startId) >= BigInt(record.candidateRange.endId) ||
              BigInt(record.candidateId) < BigInt(record.candidateRange.startId) || BigInt(record.candidateId) >= BigInt(record.candidateRange.endId))
            throw new Error("Invalid current winner provenance");
          const program = parseProgram(record.program);
          // candidateId is the original 16-nibble ID, kept intact so its
          // assigned-range provenance can be checked. Shorter effective
          // programs are represented by trimming its trailing zero nibbles.
          const candidateProgram = BigInt(record.candidateId).toString(16).toUpperCase().padStart(16, "0").replace(/0+$/, "");
          if (program.error || program.length !== group.programLength || program.nibbles !== candidateProgram || seenPrograms.has(record.candidateId))
            throw new Error("Invalid current winner program");
          seenPrograms.add(record.candidateId);
          if (!Array.isArray(record.contributorsList)) throw new Error("Invalid current winner contributors");
          const seenContributors = new Set();
          const contributors = record.contributorsList.map(contributor => {
            if (typeof contributor?.alias !== "string" || !contributor.alias.trim() || contributor.alias.length > 40 ||
                /[<>\u0000-\u001f]/.test(contributor.alias) || typeof contributor.aliasSelected !== "boolean" ||
                !uuid(contributor.robohashId) || seenContributors.has(contributor.robohashId))
              throw new Error("Invalid current winner contributor");
            seenContributors.add(contributor.robohashId);
            return { alias: contributor.alias, aliasSelected: contributor.aliasSelected, robohashId: contributor.robohashId };
          });
          return { program: program.nibbles, candidateId: record.candidateId, outputLength: record.outputLength,
            semanticsRevision: record.semanticsRevision,
            candidateRange: { startId: record.candidateRange.startId, endId: record.candidateRange.endId }, contributors };
        });
        // Ties beyond the server's cap are counted but not listed (Proposal 046).
        const tied = typeof group.tiedPrograms === "string" && /^(0|[1-9][0-9]*)$/.test(group.tiedPrograms) ? Number(group.tiedPrograms) : 0;
        return { programLength: group.programLength, winners, tiedPrograms: Math.max(tied, winners.length) };
      }).sort((left, right) => left.programLength - right.programLength);
      return { state: lengths.length ? "ready" : "empty", lengths, readAt: readAtMs };
    } catch { return { state: "error", lengths: [] }; }
  };
  const loadPersonalWinners = async accountState => {
    if (accountState !== "signed-in") return { state: "hidden", rows: [] };
    try {
      const { body } = await requestProtobuf("/api/v1/account/winners", PersonalWinnersResponse);
      const rows = validateWinners(body?.rowsList, { publicRecords: false, limit: 16 });
      if (!rows) throw new Error("Invalid personal winner records");
      return { state: rows.length ? "ready" : "empty", rows };
    } catch (error) { return { state: error.status === 404 || error.status === 503 ? "unavailable" : "error", rows: [] }; }
  };
  const loadAccountContributions = async accountState => {
    if (accountState !== "signed-in") return undefined;
    try {
      const { body } = await requestJson("/api/account/contributions");
      const decimalCount = value => Number.isSafeInteger(value) && value >= 0;
      const campaigns = body?.campaigns;
      if (!Array.isArray(campaigns) || campaigns.length > 100 || campaigns.some(campaign =>
        typeof campaign?.campaignId !== "string" || !campaign.campaignId ||
        !decimalCount(campaign.validatedRanges) || !decimalCount(campaign.awaitingValidationRanges) ||
        !decimalCount(campaign.needsReviewRanges) || !decimalCount(campaign.rejectedRanges) ||
        !Array.isArray(campaign.recentRanges) || campaign.recentRanges.length > 10 || campaign.recentRanges.some(range =>
          typeof range?.prefix !== "string" || !/^[0-9a-f]{7}$/.test(range.prefix) ||
          !["validated", "checking", "needs-review", "not-accepted"].includes(range.status))))
        throw new Error("Invalid account contribution response");
      const normalized = campaigns.map(campaign => ({ ...campaign, recentRanges: campaign.recentRanges }));
      const validatedRanges = normalized.reduce((sum, campaign) => sum + campaign.validatedRanges, 0);
      const awaitingValidationRanges = normalized.reduce((sum, campaign) => sum + campaign.awaitingValidationRanges, 0);
      const needsReviewRanges = normalized.reduce((sum, campaign) => sum + campaign.needsReviewRanges, 0);
      const rejectedRanges = normalized.reduce((sum, campaign) => sum + campaign.rejectedRanges, 0);
      return { validatedRanges, awaitingValidationRanges, needsReviewRanges, rejectedRanges, campaigns: normalized };
    } catch (error) {
      const errorText = error.status ? `Range details could not be loaded (HTTP ${error.status}: ${error.message}).` :
        error.message === "Invalid account contribution response" ? "The server returned account range details in an unexpected format." :
          "The server could not load account range details. Please try again shortly.";
      return { error: errorText };
    }
  };
  return {
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    getSnapshot() { return state; },
    async initialize() {
      const [account, campaigns, leaderboard, currentWinners, publicWinners] = await Promise.all([
        loadAccount(), loadCampaigns(), loadLeaderboard(), loadCurrentWinners(), loadPublicWinners(),
      ]);
      if (cancelled) return;
      const [personalWinners, contributionSummary] = await Promise.all([
        loadPersonalWinners(account.state), loadAccountContributions(account.state),
      ]);
      if (cancelled) return;
      const accountWithContributions = contributionSummary && !contributionSummary.error ? { ...account, contributionSummary,
        ...(account.processedRanges === undefined ? { processedRanges: contributionSummary.validatedRanges } : {}) } :
          contributionSummary?.error ? { ...account, contributionSummaryError: contributionSummary.error } : account;
      update({ account: accountWithContributions, campaigns, leaderboard, currentWinners, publicWinners, personalWinners });
    },
    async refreshLeaderboard() {
      update({ leaderboard: { ...state.leaderboard, state: "loading" } });
      const leaderboard = await loadLeaderboard();
      if (!cancelled) update({ leaderboard });
    },
    async refreshCurrentWinners() {
      update({ currentWinners: { ...state.currentWinners, state: "loading" } });
      const currentWinners = await loadCurrentWinners();
      if (!cancelled) update({ currentWinners });
    },
    async refreshPersonalWinners() {
      update({ personalWinners: { ...state.personalWinners, state: "loading" } });
      const personalWinners = await loadPersonalWinners(state.account.state);
      if (!cancelled) update({ personalWinners });
    },
    async saveAlias(alias, optedIn) {
      try {
        const request = new SetAliasRequest().setOptedIn(optedIn);
        if (alias !== null) request.setAlias(alias);
        await requestProtobuf("/api/v1/account/alias", SetAliasResponse, { method: "POST",
          headers: { "Content-Type": "application/protobuf" }, body: request.serializeBinary() });
        const [account, leaderboard, currentWinners] = await Promise.all([loadAccount(), loadLeaderboard(), loadCurrentWinners()]);
        if (!cancelled) update({ account, leaderboard, currentWinners });
        return { ok: true };
      } catch (error) {
        const message = error.status === 409 && /alias is already in use/i.test(error.message)
          ? "That alias is already in use. Please choose another alias."
          : error.message || "Could not save your alias. Please try again.";
        return { ok: false, error: message };
      }
    },
    async loadContributorProfile(robohashId) {
      if (typeof robohashId !== "string" || !ROBOHASH_ID.test(robohashId)) {
        update({ contributorProfile: { state: "not-found", robohashId } });
        return;
      }
      update({ contributorProfile: { state: "loading", robohashId } });
      let next;
      try {
        const { body } = await requestProtobuf(`/api/v1/contributors/${encodeURIComponent(robohashId)}/profile`, ContributorProfileResponse);
        const profile = validateContributorProfile(body, robohashId);
        next = profile ? { state: profile.kind === "private" ? "private" : "ready", robohashId, profile }
          : { state: "error", robohashId, error: "The server returned this profile in an unexpected format." };
      } catch (error) {
        next = error.status === 404 || error.status === 400 ? { state: "not-found", robohashId }
          : error.status === 503 ? { state: "not-ready", robohashId }
          : { state: "error", robohashId, error: error.status === 429 ? "Too many profiles were opened in a short time. Please wait a minute and try again."
            : "This profile could not be loaded. Please try again." };
      }
      // Ignore a slow response for a profile the visitor has already left.
      if (!cancelled && state.contributorProfile.robohashId === robohashId) update({ contributorProfile: next });
    },
    async setProfilePrivate(makePrivate) {
      try {
        const { body } = await requestProtobuf("/api/v1/account/profile-visibility", SetProfileVisibilityResponse, { method: "POST",
          headers: { "Content-Type": "application/protobuf" }, body: new SetProfileVisibilityRequest().setMakePrivate(makePrivate === true).serializeBinary() });
        if (typeof body?.profilePrivate !== "boolean") throw new Error("The server returned an unexpected response.");
        if (!cancelled) update({ account: { ...state.account, profilePrivate: body.profilePrivate } });
        return { ok: true, profilePrivate: body.profilePrivate };
      } catch (error) {
        return { ok: false, error: error.message || "Could not save your profile setting. Please try again." };
      }
    },
    async refreshPublicWinners() {
      update({ publicWinners: { ...state.publicWinners, state: "loading" } });
      const publicWinners = await loadPublicWinners();
      if (!cancelled) update({ publicWinners });
    },
    async signOut() {
      if (state.account.signingOut) return;
      update({ account: { ...state.account, signingOut: true, signOutError: undefined } });
      try {
        if (state.account.user) {
          await requestJson("/api/auth/sign-out", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
        }
        const response = await fetchImpl("/api/v1/account/logout", { method: "POST", credentials: "same-origin", cache: "no-store",
          headers: { Accept: "application/protobuf" } });
        if (!response.ok) throw new Error(`Server returned ${response.status}`);
        const account = await loadAccount();
        if (account.state !== "guest") throw new Error("The server still has an active session.");
        update({ account, personalWinners: { state: "hidden", rows: [] } });
      } catch {
        update({ account: { ...state.account, signingOut: false, signOutError: "Sign out failed. Please try again." } });
      }
    },
    async checkDevice() {
      if (state.device.state === "checking" || state.speedTest.state === "running") return;
      update({ device: { state: "checking", result: null, error: "" } });
      const abortController = new AbortController();
      deviceCheckAbort = abortController;
      try {
        const result = await runDeviceDetection({ WorkerImpl, onProgress: onDeviceProgress, signal: abortController.signal });
        if (!cancelled) {
          const persistedResult = saveLastDeviceCheck(result) || result;
          update({ device: { state: "complete", result: persistedResult, error: "" },
            unsupported: !result.cpu.available && !result.gpu.available });
        }
      } catch (error) {
        if (!cancelled && error.name !== "AbortError") update({ device: {
          state: "error", result: null, error: error.message,
          diagnostic: encodeErrorDiagnostic(error, { code: "EVALUATOR_START", detail: error.diagnosticDetail }),
        }, unsupported: true });
      } finally { if (deviceCheckAbort === abortController) deviceCheckAbort = undefined; }
    },
    cancelDeviceCheck() {
      deviceCheckAbort?.abort();
      update({ device: { state: "idle", result: null, error: "" } });
    },
    async runSpeedTest() {
      if (state.speedTest.state === "running" || state.device.state === "checking") return;
      update({ speedTest: { state: "running", result: null, error: "", progress: null, histories: {} } });
      const abortController = new AbortController();
      speedTestAbort = abortController;
      try {
        const result = await runSpeedTest({
          WorkerImpl, signal: abortController.signal,
          cpuWorkerSetting: readSavedRunConfiguration()?.cpuWorkers ?? "auto",
          onProgress: progress => { if (!cancelled) update({ speedTest: {
            ...state.speedTest, state: "running", result: null, error: "", progress,
            histories: progress.histories ?? { ...state.speedTest.histories, [progress.backend]: progress.history },
          } }); },
        });
        if (!cancelled) {
          const persistedResult = saveLastSpeedTest(result) || result;
          if (result.recommendedBackend) {
            const saved = readSavedRunConfiguration() ?? {};
            saveRunConfiguration({ ...saved, backend: result.recommendedBackend,
              ...(result.recommendedBackend === "cpu" ? {
                cpuWorkers: result.fastestCpuBackend === "cpu-multicore" ? String(result.cpuWorkers) : "1",
              } : {}), recommendedBackend: result.recommendedBackend });
          }
          update({ speedTest: { state: "complete", result: persistedResult, error: "", progress: null,
            histories: { cpu: result.cpu?.history ?? [], "cpu-multicore": result.cpuMulticore?.history ?? [], webgpu: result.gpu?.history ?? [] } } });
          return result;
        }
        return result;
      } catch (error) {
        if (!cancelled && error.name !== "AbortError") update({ speedTest: {
          state: "error", result: null, error: error.message,
          diagnostic: encodeErrorDiagnostic(error, { code: "SPEED_TEST", detail: error.diagnosticDetail }),
        } });
      } finally { if (speedTestAbort === abortController) speedTestAbort = undefined; }
    },
    cancelSpeedTest() {
      speedTestAbort?.abort();
      update({ speedTest: { state: "idle", result: null, error: "", progress: null } });
    },
    dispose() { cancelled = true; deviceCheckAbort?.abort(); speedTestAbort?.abort(); listeners.clear(); },
  };
}
