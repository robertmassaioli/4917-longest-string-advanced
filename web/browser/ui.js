import { decodeProgramId, parseExactDecimal, domainSize } from "./candidate-range.js";
import { findLocalTimeCandidates, resolveFutureLocalTime } from "./local-time-resolver.js";
import { buildRunStopCondition, parsePositiveWholeNumber } from "./solve-config.js";
import { deletePendingUploads, getPendingUpload, getPendingUploads, putPendingUpload, receiptMatchesPayload } from "./upload-queue.js";
import { isWithinLocalSchedule } from "./run-schedule.js";
import { MAX_CPU_WORKERS, mergeUnitResults, partitionCandidateInterval, resolveCpuWorkerCount } from "./cpu-worker-pool.js";
import { partitionPrefixReplayInterval, pendingPrefixReplayBlockIndexes, prefixReplayFreeSuffixNibbles,
  takeNextPrefixReplayBlockIndex } from "./prefix-replay-pool.js";
import { DEFAULT_BATCH_PROCESSING_WINDOW_MS, DEFAULT_CANDIDATE_RANGE_LEASE_MS,
  planCandidateBatch, resolvePreflightBackend } from "./candidate-batch-planner.js";
import { ApiError, CampaignListResponse, ConfigurationResponse, runsProtobuf } from "./protobuf-api.js";

const output = document.querySelector("#output");
const start = document.querySelector("#start");
const cancel = document.querySelector("#cancel");
const search = document.querySelector("#search");
const searchOutput = document.querySelector("#search-output");
const cpuSearchOption = document.querySelector('#search-backend option[value="cpu"]');
const solveButton = document.querySelector("#solve-unit");
const pauseSolveButton = document.querySelector("#pause-solve");
const resumeSolveButton = document.querySelector("#resume-solve");
const stopSolveButton = document.querySelector("#stop-solve");
const newSolveRunButton = document.querySelector("#new-solve-run");
const switchSolveCpuButton = document.querySelector("#solve-switch-cpu");
const solveOutput = document.querySelector("#solve-output");
const solveMode = document.querySelector("#solve-mode");
const solveLength = document.querySelector("#solve-length");
const solveCount = document.querySelector("#solve-count");
const solveRequestedRanges = document.querySelector("#solve-requested-ranges");
const solveImmediateResults = document.querySelector("#solve-immediate-results");
const solveAllowance = document.querySelector("#solve-allowance");
const solveUnitSize = document.querySelector("#solve-unit-size");
const FIXED_CANDIDATE_RANGE_SIZE = 68_719_476_736n;
const solveBackend = document.querySelector("#solve-backend");
const solveCpuWorkers = document.querySelector("#solve-cpu-workers");
const solveIntensity = document.querySelector("#solve-intensity");
const solveDuration = document.querySelector("#solve-duration");
const solveDurationUnit = document.querySelector("#solve-duration-unit");
const solveUntilCondition = document.querySelector("#solve-until-condition");
const solveDeadlineDate = document.querySelector("#solve-deadline-date");
const solveDeadlineTime = document.querySelector("#solve-deadline-time");
const solveTimeZone = document.querySelector("#solve-time-zone");
const solveOffset = document.querySelector("#solve-offset");
const solveDeadlinePreview = document.querySelector("#solve-deadline-preview");
const solveScheduleStart = document.querySelector("#solve-schedule-start");
const solveScheduleEnd = document.querySelector("#solve-schedule-end");
const scheduleTimeZoneLabel = document.querySelector("#schedule-time-zone-label");
const solveUploadStatus = document.querySelector("#solve-upload-status");
const solveBackendStatus = document.querySelector("#solve-backend-status");
if (solveBackendStatus && !solveBackendStatus.textContent.trim())
  solveBackendStatus.textContent = "Automatic tries WebGPU first, then falls back to the configured WASM CPU workers.";
if (solveOutput && !solveOutput.textContent.trim())
  solveOutput.textContent = "Ready. Review your saved run configuration, then start.";
if (solveUploadStatus && !solveUploadStatus.textContent.trim())
  solveUploadStatus.textContent = "No pending candidate-range upload.";
const accountIsSignedIn = () => document.querySelector(".site-shell")?.dataset.accountState === "signed-in";
const solveRunStorageKey = "p18-browser-solve-run-v3";
const solveConfigurationStorageKey = "p18-run-configuration-v1";
const lastSpeedTestStorageKey = "p18-last-speed-test-v1";
const legacySolveRunStorageKeys = ["p18-demo-length-2-run-v2"];
const solveGuestStorageKey = "p18-browser-guest-v2";
const legacySolveGuestStorageKeys = ["p18-demo-length-2-guest-v1"];
let solveCampaigns = [];
let worker;
let workerMode;
let solveWorker;
const solvePoolSessions = new Map();
let solveRunning = false;
let solvePauseRequested = false;
let solveStopRequested = false;
let solveRunInfo;
let solveCompletedLocal = 0n;
let activeSpeedTestResult;
let localTimeDeadlineMono = null;
let uploadDeliveryPromise;
let reservationConfigPromise;
let scheduledRunActive = false;
let scheduledRunConfig;
let scheduledRunTimer;
let schedulePausePending = false;
let lastRangeProgressPublishedAt = 0;
let pendingRangeProgress = null;
let rangeProgressTimer = null;

function publishRangeProgress(assignment, completed, total, backend, phase = "searching", force = false, extra = {}) {
  const rangeKey = `${assignment.runId ?? solveRunInfo?.runId ?? "run"}:${assignment.jobId ?? "range"}:${assignment.lease?.generation ?? assignment.lease?.leaseId ?? "0"}`;
  const pendingRanges = (solveRunInfo?.pendingAssignments ?? []).filter(next => Date.parse(next.lease?.expiresAt) > Date.now()).length;
  const isComplete = phase === "complete";
  const hasCurrentRange = Boolean(solveRunInfo?.activeAssignment) && !isComplete;
  const rangesRemaining = pendingRanges + Number(hasCurrentRange);
  const allocatedRanges = Number(solveRunInfo?.activeBatchAllocated ?? (pendingRanges + Number(Boolean(solveRunInfo?.activeAssignment))));
  const prefix = assignment.prefix ?? (assignment.length === 16
    ? (BigInt(assignment.interval.startId) >> 36n).toString(16).padStart(7, "0") : undefined);
  pendingRangeProgress = {
    rangeKey,
    ...(prefix ? { prefix } : {}),
    allocatedRanges,
    rangesRemaining,
    completed: String(completed ?? "0"),
    total: String(total ?? "0"),
    backend: String(backend ?? "unknown"),
    phase,
    ...extra,
    updatedAt: Date.now(),
  };
  const publish = () => {
    if (!pendingRangeProgress) return;
    const detail = pendingRangeProgress;
    pendingRangeProgress = null;
    lastRangeProgressPublishedAt = Date.now();
    window.dispatchEvent(new CustomEvent("p18:range-progress", { detail }));
  };
  const wait = 1000 - (Date.now() - lastRangeProgressPublishedAt);
  if (force || wait <= 0) {
    if (rangeProgressTimer !== null) window.clearTimeout(rangeProgressTimer);
    rangeProgressTimer = null;
    publish();
  } else if (rangeProgressTimer === null) {
    rangeProgressTimer = window.setTimeout(() => {
      rangeProgressTimer = null;
      publish();
    }, wait);
  }
}

function assignmentFromWire(value) {
  if (!value || typeof value !== "object" || typeof value.prefix !== "string") return value;
  if (!/^[0-9a-f]{7}$/.test(value.prefix)) throw new Error("Server returned an invalid seven-nibble candidate prefix.");
  const start = BigInt(`0x${value.prefix}`) << 36n;
  const { prefix: _prefix, ...identity } = value;
  return { ...identity, prefix: (start >> 36n).toString(16).padStart(7, "0"), length: 16,
    interval: { startId: start.toString(), endId: (start + FIXED_CANDIDATE_RANGE_SIZE).toString() } };
}

function assignmentToWire(value) {
  if (!value || value.length !== 16) throw new Error("Only seven-nibble candidate ranges are supported by the run API.");
  const start = BigInt(value.interval.startId), end = BigInt(value.interval.endId);
  if (end - start !== FIXED_CANDIDATE_RANGE_SIZE || start % FIXED_CANDIDATE_RANGE_SIZE !== 0n)
    throw new Error("Assignment is not one complete seven-nibble prefix range.");
  const { interval: _interval, length: _length, ...identity } = value;
  return { ...identity, prefix: (start >> 36n).toString(16).padStart(7, "0") };
}

async function reservationConfig() {
  reservationConfigPromise ??= fetch("/api/v1/config", {
    credentials: "same-origin", cache: "no-store", headers: { Accept: "application/protobuf" },
  }).then(async response => {
    if (!response.ok) throw await protobufHttpError(response);
    return ConfigurationResponse.deserializeBinary(new Uint8Array(await response.arrayBuffer())).toObject();
  }).then(value => ({ maxLeaseDurationMs: Number(value.maxLeaseDurationMs),
    maxOutstandingUnits: value.maxOutstandingUnits,
    maxOutstandingCandidates: value.maxOutstandingCandidates }));
  return reservationConfigPromise;
}

async function protobufHttpError(response) {
  const type = response.headers.get("content-type")?.split(";", 1)[0]?.toLowerCase();
  if (type !== "application/protobuf") return new Error(`Server returned ${response.status}`);
  const error = ApiError.deserializeBinary(new Uint8Array(await response.arrayBuffer())).toObject();
  const result = new Error(`Server returned ${response.status}: ${error.message || "request failed"}`);
  result.status = response.status;
  result.code = error.code;
  return result;
}

function bestSavedSpeedTest() {
  try {
    const saved = JSON.parse(localStorage.getItem(lastSpeedTestStorageKey) ?? "null");
    if (saved) return saved;
  } catch { /* Use the in-memory result if storage is unavailable or invalid. */ }
  return activeSpeedTestResult;
}

function remainingScheduleWindowMs(schedule, now = new Date()) {
  if (!isWithinLocalSchedule(now, schedule)) return 0;
  const toMinuteBoundary = 60_000 - (now.getSeconds() * 1000 + now.getMilliseconds());
  for (let minute = 0; minute < 24 * 60; minute++) {
    const offset = toMinuteBoundary + minute * 60_000;
    if (!isWithinLocalSchedule(new Date(now.getTime() + offset), schedule)) return offset;
  }
  return 24 * 60 * 60_000;
}

function configuredTimeRemainingMs(config = solveRunInfo) {
  if (config === solveRunInfo && solveRunInfo?.runId) return remainingTimeBudgetMs();
  if (config?.mode === "duration") return config.durationMs;
  if (config?.deadlineAt) return Math.max(0, Date.parse(config.deadlineAt) - Date.now());
  if (config?.mode === "schedule") return remainingScheduleWindowMs(config.schedule);
  return Infinity;
}

function remainingConfiguredRanges(config = solveRunInfo) {
  if (!config?.allowance) return Infinity;
  const allowed = BigInt(config.allowance);
  const completed = config === solveRunInfo ? solveCompletedLocal / FIXED_CANDIDATE_RANGE_SIZE : 0n;
  const remaining = allowed > completed ? allowed - completed : 0n;
  return Number(remaining > 10n ? 10n : remaining);
}

function makeBatchPlan(speedTest, config, serverConfig) {
  if (config?.backend?.startsWith("prefix-replay-") && Number.isSafeInteger(config.prefixReplayRate) && config.prefixReplayRate > 0) {
    const workers = config.backend === "prefix-replay-single" ? 1 : resolveCpuWorkerCount(config.cpuWorkers);
    speedTest = workers === 1 ? { cpu: { rate: config.prefixReplayRate }, cpuWorkers: 1 }
      : { cpu: null, cpuMulticore: { rate: config.prefixReplayRate }, cpuWorkers: workers };
  }
  return planCandidateBatch({ speedTest, leaseDurationMs: serverConfig.maxLeaseDurationMs ?? DEFAULT_CANDIDATE_RANGE_LEASE_MS,
    configuredMaximum: Number(solveRequestedRanges.value), remainingRanges: remainingConfiguredRanges(config),
    remainingTimeMs: configuredTimeRemainingMs(config) });
}

async function runStartPreflight(config) {
  const serverConfig = await reservationConfig();
  const planOptions = { leaseDurationMs: serverConfig.maxLeaseDurationMs ?? DEFAULT_CANDIDATE_RANGE_LEASE_MS,
    configuredMaximum: Number(solveRequestedRanges.value), remainingRanges: remainingConfiguredRanges(config),
    remainingTimeMs: configuredTimeRemainingMs(config) };
  const requestedBackend = config.backend ?? solveBackend.value;
  const savedSpeedTest = bestSavedSpeedTest();
  const { result, plan } = await new Promise((resolve, reject) => {
    window.dispatchEvent(new CustomEvent("p18:run-preflight", { detail: { planOptions, speedTest: savedSpeedTest,
      backend: requestedBackend, cpuWorkers: config.cpuWorkers ?? solveCpuWorkers.value, resolve, reject } }));
  });
  if (plan.batchSize < 1) throw new Error("Thank you for offering to help. This device cannot finish one full candidate range within the time remaining and the twofold lease safety margin. Choose a faster evaluator or adjust the run time settings.");
  config.backend = resolvePreflightBackend(requestedBackend, result.recommendedBackend);
  if (requestedBackend.startsWith("prefix-replay-")) config.prefixReplayRate = plan.fastest.rate;
  config.batchUploadEligible = plan.batchUploadEligible;
  config.requestedRanges = plan.batchSize;
  if (!requestedBackend.startsWith("prefix-replay-")) activeSpeedTestResult = result;
  config.cpuWorkers = requestedBackend.startsWith("prefix-replay-") ? String(config.cpuWorkers ?? solveCpuWorkers.value)
    : result.recommendedBackend === "cpu" && result.fastestCpuBackend === "cpu"
    ? "1" : String(result.cpuWorkers ?? config.cpuWorkers ?? solveCpuWorkers.value);
  return plan;
}

async function requestedRangesForLease() {
  const serverConfig = await reservationConfig();
  const plan = makeBatchPlan(bestSavedSpeedTest(), solveRunInfo, serverConfig);
  if (plan.batchSize < 1) {
    if (plan.remainingRanges === 0) return { requestedRanges: 0 };
    throw new Error("The remaining run time is too short to safely request another full candidate range.");
  }
  return { requestedRanges: plan.batchSize, batchUploadEligible: plan.batchUploadEligible };
}

function readSavedSolveRun() {
  try {
    const current = localStorage.getItem(solveRunStorageKey);
    if (current !== null) return JSON.parse(current);
    for (const key of legacySolveRunStorageKeys) {
      const legacy = localStorage.getItem(key);
      if (legacy === null) continue;
      const saved = JSON.parse(legacy);
      localStorage.setItem(solveRunStorageKey, JSON.stringify(saved));
      return saved;
    }
    return null;
  }
  catch { return null; }
}

function readSavedRunConfiguration() {
  try {
    const value = JSON.parse(localStorage.getItem(solveConfigurationStorageKey) ?? "null");
    if (!value || typeof value !== "object") return null;
    return value;
  } catch { return null; }
}

function resolveConfiguredBackend(backend) {
  // Keep Auto as a policy, rather than resolving it from a stale speed-test
  // result. runSolveWorker tries WebGPU first and then the configured CPU pool.
  return backend;
}

function syncRunTypeOptions() {
  const runType = solveMode.value === "deadline" ? "count" : solveMode.value;
  for (const radio of document.querySelectorAll('input[name="run-type"]'))
    radio.checked = radio.value === runType;
}

function restoreRunConfiguration() {
  const saved = readSavedRunConfiguration();
  if (!saved) return;
  if (["manual", "schedule", "count", "duration", "deadline"].includes(saved.mode)) solveMode.value = saved.mode;
  if (typeof saved.count === "string") solveCount.value = saved.count;
  if (Number.isInteger(saved.requestedRanges) && saved.requestedRanges >= 1 && saved.requestedRanges <= 10) solveRequestedRanges.value = String(saved.requestedRanges);
  if (typeof saved.sendResultsImmediately === "boolean") solveImmediateResults.checked = saved.sendResultsImmediately;
  if (typeof saved.allowance === "string") solveAllowance.value = saved.allowance;
  if (typeof saved.durationValue === "string") solveDuration.value = saved.durationValue;
  else if (typeof saved.durationMinutes === "string") solveDuration.value = saved.durationMinutes;
  if (["minutes", "hours", "days", "weeks"].includes(saved.durationUnit)) solveDurationUnit.value = saved.durationUnit;
  solveUntilCondition.value = solveMode.value === "deadline" ? "deadline" : "count";
  if (typeof saved.unitSize === "string") solveUnitSize.value = saved.unitSize;
  if (["auto", "gpu", "cpu", "prefix-replay-single", "prefix-replay-multicore"].includes(saved.backend)) solveBackend.value = saved.backend;
  if (saved.cpuWorkers === "auto" || (Number.isInteger(Number(saved.cpuWorkers)) && Number(saved.cpuWorkers) >= 1 && Number(saved.cpuWorkers) <= MAX_CPU_WORKERS))
    solveCpuWorkers.value = String(saved.cpuWorkers);
  if (["low", "balanced", "high"].includes(saved.intensity)) solveIntensity.value = saved.intensity;
  if (typeof saved.deadlineDate === "string") solveDeadlineDate.value = saved.deadlineDate;
  if (typeof saved.deadlineTime === "string") solveDeadlineTime.value = saved.deadlineTime;
  if (typeof saved.deadlineTimeZone === "string") solveTimeZone.value = saved.deadlineTimeZone;
  if (typeof saved.scheduleStart === "string") solveScheduleStart.value = saved.scheduleStart;
  if (typeof saved.scheduleEnd === "string") solveScheduleEnd.value = saved.scheduleEnd;
  if (Array.isArray(saved.scheduleWeekdays)) {
    const selected = new Set(saved.scheduleWeekdays);
    for (const day of document.querySelectorAll('input[name="schedule-day"]')) day.checked = selected.has(day.value);
  }
}

function persistRunConfiguration() {
  const localTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const value = {
    mode: solveMode.value,
    count: solveCount.value,
    requestedRanges: Number(solveRequestedRanges.value),
    sendResultsImmediately: solveImmediateResults.checked,
    allowance: solveAllowance.value,
    durationValue: solveDuration.value,
    durationUnit: solveDurationUnit.value,
    durationMinutes: solveDurationUnit.value === "minutes" ? solveDuration.value : undefined,
    untilCondition: ["count", "deadline"].includes(solveMode.value) ? solveMode.value : solveUntilCondition.value,
    unitSize: solveUnitSize.value,
    backend: solveBackend.value,
    cpuWorkers: solveCpuWorkers.value,
    intensity: solveIntensity.value,
    deadlineDate: solveDeadlineDate.value,
    deadlineTime: solveDeadlineTime.value,
    deadlineTimeZone: solveTimeZone.value,
    scheduleStart: solveScheduleStart.value,
    scheduleEnd: solveScheduleEnd.value,
    scheduleWeekdays: [...document.querySelectorAll('input[name="schedule-day"]:checked')].map(day => day.value),
    scheduleTimeZone: localTimeZone,
  };
  const prior = readSavedRunConfiguration();
  if (["cpu", "gpu"].includes(prior?.recommendedBackend)) value.recommendedBackend = prior.recommendedBackend;
  try {
    localStorage.setItem(solveConfigurationStorageKey, JSON.stringify(value));
    document.dispatchEvent(new CustomEvent("p18:run-configuration-saved", { detail: value }));
  } catch { /* Private browsing may disable local storage; current controls still work for this page. */ }
}

async function solveRequest(path, body, method = "POST", extraHeaders = {}) {
  const requestMessage = runRequestMessage(path, body);
  const response = await fetch(path, {
    method, credentials: "same-origin", cache: "no-store",
    headers: { Accept: "application/protobuf", ...(requestMessage ? { "Content-Type": "application/protobuf" } : {}), ...extraHeaders },
    ...(requestMessage ? { body: requestMessage.serializeBinary() } : {}),
  });
  const value = response.status === 204 ? null : response.ok
    ? decodeCampaignResponse(path, new Uint8Array(await response.arrayBuffer()))
    : await protobufHttpError(response);
  if (!response.ok) {
    const error = value;
    error.status = response.status;
    throw error;
  }
  return value;
}

function runRequestMessage(path, body) {
  if (!path.startsWith("/api/v1/campaigns/")) return null;
  const P = runsProtobuf;
  if (path.endsWith("/leases")) return new P.LeaseCandidateRangesRequest()
    .setRequestedRanges(body.requestedRanges).setRequestId(body.requestId);
  if (path.endsWith("/results:batch")) return new P.SubmitCandidateRangeBatchRequest().setSubmissionsList(body.submissions.map(item =>
    new P.SubmitCandidateRangeRequest().setSubmissionId(item.submissionId)
      .setAssignment(assignmentMessage(item.assignment)).setResult(candidateResultMessage(item.result))));
  return null;
}

function assignmentMessage(value) {
  const P = runsProtobuf;
  const prefix = value.prefix ?? (value.length === 16
    ? (BigInt(value.interval.startId) >> 36n).toString(16).padStart(7, "0") : "");
  if (!/^[0-9a-f]{7}$/.test(prefix)) throw new Error("Only complete seven-nibble candidate ranges can be submitted by this client.");
  return new P.AssignedCandidateRange().setJobId(value.jobId).setCampaignId(value.campaignId)
    .setPrefix(prefix).setLease(new P.LeaseMetadata().setGeneration(value.lease.generation).setToken(value.lease.token)
      .setExpiresAtMs(String(Date.parse(value.lease.expiresAt))))
    .setEvaluator(new P.EvaluatorIdentity().setSemanticsRevision(value.evaluator.semanticsRevision).setBuildId(value.evaluator.buildId));
}

function candidateResultMessage(value) {
  const P = runsProtobuf;
  const outcomes = new P.OutcomeCounts().setHalted(value.outcomes.halted).setCycled(value.outcomes.cycled)
    .setPruned(value.outcomes.pruned).setErrors(value.outcomes.errors);
  const winners = Object.entries(value.winnersByLength).map(([length, bucket]) => new P.LengthResult()
    .setEffectiveProgramLength(Number(length)).setBestScore(bucket.bestScore)
    .setWinnersList(bucket.winners.map(winner => new P.WinningCandidate().setId(winner.id))));
  return new P.CandidateRangeResult().setJobId(value.jobId).setCampaignId(value.campaignId)
    .setLeaseGeneration(value.leaseGeneration)
    .setEvaluator(new P.EvaluatorIdentity().setSemanticsRevision(value.evaluator.semanticsRevision).setBuildId(value.evaluator.buildId))
    .setOutcomes(outcomes).setWinnersByLengthList(winners);
}

function decodeCampaignResponse(path, bytes) {
  const P = runsProtobuf;
  const Type = path.endsWith("/leases") ? P.LeaseCandidateRangesResponse
    : path.endsWith("/results:batch") ? P.SubmitCandidateRangeBatchResponse : P.ReadAccountCampaignResponse;
  const value = Type.deserializeBinary(bytes).toObject();
  if (path.endsWith("/leases")) return { status: leaseOutcomeName(value.outcome),
    reason: value.waitingReason === P.LeaseWaitingReason.LEASE_WAITING_REASON_RESERVATION_LIMIT ? "reservation-limit" : undefined,
    assignments: value.assignmentsList.map(assignmentObject) };
  if (path.endsWith("/results:batch")) return { outcomes: value.outcomesList.map(item => ({
    submissionId: item.submissionId, status: Object.entries(P.BatchSubmissionStatus)
      .find(([, number]) => number === item.status)?.[0]?.replace("BATCH_SUBMISSION_STATUS_", "").toLowerCase(),
    errorCode: item.errorCode, receipt: receiptObject(item.receipt),
  })) };
  return { outstandingLeases: value.outstandingLeasesList.map(x => x),
    outstandingCandidates: value.outstandingCandidates, outstandingUnits: value.outstandingUnits,
    submittedCandidates: value.submittedCandidates, receipts: value.receiptsList.map(receiptObject),
    evidence: value.evidenceList, pendingIngestionCount: value.pendingIngestionCount,
    statusNextCursor: value.statusNextCursor, receiptNextCursor: value.receiptNextCursor, evidenceNextCursor: value.evidenceNextCursor };
}

function assignmentObject(value) {
  const assignment = { ...value, lease: { ...value.lease, expiresAt: new Date(Number(value.lease?.expiresAtMs)).toISOString() } };
  return assignmentFromWire(assignment);
}
function leaseOutcomeName(value) {
  return Object.entries(runsProtobuf.LeaseOutcome).find(([, number]) => number === value)?.[0]
    ?.replace("LEASE_OUTCOME_", "").toLowerCase();
}
function receiptObject(value) {
  if (!value) return value;
  const state = value.state === runsProtobuf.SubmissionState.SUBMISSION_STATE_RECEIVED ? "received" : "";
  const validation = value.validation === runsProtobuf.SubmissionValidation.SUBMISSION_VALIDATION_PENDING ? "pending" : "";
  const result = resultObject(value.result);
  return { ...value, state, validation, receivedAt: new Date(Number(value.receivedAtMs)).toISOString(),
    result, resultValidation: value.resultValidation };
}
function resultObject(value) {
  const winnersByLength = Object.fromEntries(value.winnersByLengthList.map(entry => [String(entry.effectiveProgramLength),
    { bestScore: entry.bestScore, winners: entry.winnersList.map(winner => ({ id: winner.id })) }]));
  return { protocolVersion: 3, kind: "unit-result", jobId: value.jobId, campaignId: value.campaignId,
    leaseGeneration: value.leaseGeneration, evaluator: value.evaluator, outcomes: value.outcomes, winnersByLength };
}

function showUploadQueueMessage(message) {
  solveUploadStatus.textContent = message;
}

async function migrateLegacyPendingUpload() {
  const saved = readSavedSolveRun();
  if (!saved?.pendingSubmission) return;
  await putPendingUpload(saved.pendingSubmission);
  delete saved.pendingSubmission;
  localStorage.setItem(solveRunStorageKey, JSON.stringify(saved));
}

async function deliverPendingUploadOnce() {
  let records;
  try {
    await migrateLegacyPendingUpload();
    const pending = await getPendingUploads();
    records = readSavedRunConfiguration()?.sendResultsImmediately ? pending?.slice(0, 1) : pending;
    if (!records?.length) {
      showUploadQueueMessage("No pending candidate-range upload.");
      return true;
    }
    const campaignId = records[0].payload.assignment.campaignId;
    if (!navigator.onLine) {
      showUploadQueueMessage(`${records.length} complete candidate range${records.length === 1 ? " is" : "s are"} safely queued; waiting for a connection.`);
      return false;
    }
    if (records.some(record => record.payload.assignment.campaignId !== campaignId)) throw new Error("Saved results from different campaigns cannot share a batch");
    showUploadQueueMessage(`Uploading ${records.length} saved candidate-range result${records.length === 1 ? "" : "s"} in one batch request…`);
    const outcomes = (await solveRequest(`/api/v1/campaigns/${encodeURIComponent(campaignId)}/results:batch`, {
      submissions: records.map(record => ({ ...record.payload,
        assignment: assignmentToWire(record.payload.assignment) })),
    })).outcomes;
    if (!Array.isArray(outcomes) || outcomes.length !== records.length)
      throw new Error("Server acknowledgement did not include every saved result; evidence remains queued");
    const byId = new Map(outcomes.map(outcome => [outcome.submissionId, outcome]));
    const acceptedIds = [];
    for (const record of records) {
      const outcome = byId.get(record.submissionId);
      if (!outcome) throw new Error("Server acknowledgement did not match a saved result; evidence remains queued");
      if (["accepted", "already_recorded"].includes(outcome.status)) {
        if (!receiptMatchesPayload(outcome.receipt, record.payload))
          throw new Error(`Server acknowledgement did not match saved result ${record.submissionId}; evidence remains queued`);
        acceptedIds.push(record.submissionId);
      } else {
        showUploadQueueMessage(`Candidate range ${record.submissionId} was rejected (${outcome.errorCode || "unknown_error"}); its evidence remains stored locally.`);
      }
    }
    if (acceptedIds.length) await deletePendingUploads(acceptedIds);
    if (solveRunInfo?.campaignId === campaignId) {
      const acceptedJobs = new Set(records.filter(record => acceptedIds.includes(record.submissionId))
        .map(record => record.payload.assignment.jobId));
      if (acceptedJobs.has(solveRunInfo.activeAssignment?.jobId)) delete solveRunInfo.activeAssignment;
      localStorage.setItem(solveRunStorageKey, JSON.stringify(solveRunInfo));
      await refreshSolveStatus().catch(() => null);
    }
    const allAccepted = acceptedIds.length === records.length;
    if (allAccepted) showUploadQueueMessage(`durable server receipt recorded for ${acceptedIds.length} candidate-range result${acceptedIds.length === 1 ? "" : "s"}; validation is pending.`);
    return allAccepted;
  } catch (error) {
    if (records?.length && (error.status === 400 || error.status === 409)) {
      showUploadQueueMessage(`Saved candidate range${records.length === 1 ? "" : " batch"} is stale or rejected. Its evidence remains stored locally and has not been credited: ${error.message}`);
    } else {
      showUploadQueueMessage(`Upload remains queued locally${records?.length ? ` (${records.length} results)` : ""}; no new candidate range will be leased: ${error.message}`);
    }
    return false;
  }
}

function deliverPendingUpload() {
  if (uploadDeliveryPromise) return uploadDeliveryPromise;
  uploadDeliveryPromise = deliverPendingUploadOnce().finally(() => { uploadDeliveryPromise = undefined; });
  return uploadDeliveryPromise;
}

async function ensureSolveGuest() { /* No guest identity is created; lease calls require the signed-in account. */ }

document.addEventListener("submit", async event => {
  const form = event.target instanceof HTMLFormElement && event.target.matches("#account-sign-in form") ? event.target : null;
  if (!form) return;
  event.preventDefault();
  const submit = form.querySelector("button[type='submit']");
  if (submit) submit.disabled = true;
  try {
    await ensureSolveGuest();
    form.submit();
  } catch (error) {
    const status = document.querySelector("#account-status");
    if (status) status.textContent = `Could not prepare sign-in: ${error.message}`;
    if (submit) submit.disabled = false;
  }
});

function validPositiveInput(input, maximum, name) {
  return parsePositiveWholeNumber(input.value, maximum, name);
}

function updateSolveMode() {
  document.querySelector("#solve-count-label").hidden = solveMode.value !== "count";
  document.querySelector("#solve-allowance-label").hidden = true;
  document.querySelector("#solve-duration-label").hidden = solveMode.value !== "duration";
  document.querySelector("#solve-deadline-fields").hidden = solveMode.value !== "deadline";
  document.querySelector("#solve-schedule-fields").hidden = solveMode.value !== "schedule";
  document.querySelector("#solve-until-fields").hidden = !["count", "deadline"].includes(solveMode.value);
  if (["count", "deadline"].includes(solveMode.value)) solveUntilCondition.value = solveMode.value;
  syncRunTypeOptions();
}
solveMode.addEventListener("change", () => { updateSolveMode(); persistRunConfiguration(); });
for (const radio of document.querySelectorAll('input[name="run-type"]')) {
  radio.addEventListener("change", () => {
    if (!radio.checked) return;
    solveMode.value = radio.value;
    solveMode.dispatchEvent(new Event("change"));
  });
}
solveUntilCondition.addEventListener("change", () => {
  solveMode.value = solveUntilCondition.value;
  solveMode.dispatchEvent(new Event("change"));
});
updateSolveMode();

function initializeDeadlineInputs() {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  solveTimeZone.value = timeZone;
  const local = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(Date.now() + 30 * 60_000));
  const parts = Object.fromEntries(local.filter(part => part.type !== "literal").map(part => [part.type, part.value]));
  solveDeadlineDate.value = `${parts.year}-${parts.month}-${parts.day}`;
  solveDeadlineTime.value = `${parts.hour}:${parts.minute}`;
}

function updateDeadlinePreview() {
  const localDate = solveDeadlineDate.value;
  const localTime = solveDeadlineTime.value;
  const timeZone = solveTimeZone.value.trim();
  if (!localDate || !localTime || !timeZone) {
    solveDeadlinePreview.textContent = "Choose a local date, time, and IANA zone.";
    document.querySelector("#solve-offset-label").hidden = true;
    return;
  }
  try {
    const candidates = findLocalTimeCandidates({ localDate, localTime, timeZone });
    const previous = solveOffset.value;
    solveOffset.replaceChildren();
    if (candidates.length > 1) {
      solveOffset.add(new Option("Choose an offset", ""));
      for (const candidate of candidates) solveOffset.add(new Option(candidate.offset, String(candidate.offsetMinutes)));
      if (candidates.some(candidate => String(candidate.offsetMinutes) === previous)) solveOffset.value = previous;
      document.querySelector("#solve-offset-label").hidden = false;
      if (!solveOffset.value) {
        solveDeadlinePreview.textContent = `This local time occurs twice in ${timeZone}. Choose one of the listed UTC offsets.`;
        return;
      }
    } else {
      document.querySelector("#solve-offset-label").hidden = true;
    }
    const resolved = resolveFutureLocalTime({ localDate, localTime, timeZone,
      ...(candidates.length > 1 ? { selectedOffset: solveOffset.value } : {}) });
    const localLabel = new Intl.DateTimeFormat("en-AU", { timeZone, dateStyle: "full", timeStyle: "short" })
      .format(new Date(resolved.chosen.epochMs));
    solveDeadlinePreview.textContent = `Local: ${localLabel} ${timeZone} (${resolved.chosen.offset})\nUTC: ${resolved.utc}`;
  } catch (error) {
    document.querySelector("#solve-offset-label").hidden = true;
    solveDeadlinePreview.textContent = error.message;
  }
}

initializeDeadlineInputs();
restoreRunConfiguration();
for (const input of [solveDeadlineDate, solveDeadlineTime, solveTimeZone, solveOffset]) {
  input.addEventListener("change", () => { updateDeadlinePreview(); persistRunConfiguration(); });
  input.addEventListener("input", () => { updateDeadlinePreview(); persistRunConfiguration(); });
}
for (const input of [solveScheduleStart, solveScheduleEnd, solveCount, solveRequestedRanges, solveImmediateResults, solveAllowance, solveDuration, solveDurationUnit, solveUnitSize, solveBackend, solveCpuWorkers, solveIntensity])
  for (const eventName of ["change", "input"]) input.addEventListener(eventName, persistRunConfiguration);
for (const day of document.querySelectorAll('input[name="schedule-day"]')) day.addEventListener("change", persistRunConfiguration);
scheduleTimeZoneLabel.textContent = readSavedRunConfiguration()?.scheduleTimeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "your local time";
updateDeadlinePreview();
updateSolveMode();

function buildSolveConfig() {
  const mode = solveMode.value;
  const campaign = solveCampaigns.find(item => item.campaignId === solveLength.value);
  if (!campaign) throw new RangeError("Choose a campaign enabled by this server");
  const unitSize = FIXED_CANDIDATE_RANGE_SIZE;
  solveUnitSize.value = unitSize.toString();
  solveUnitSize.disabled = true;
  const rangeSize = 1n << (4n * BigInt(Math.min(9, campaign.length)));
  const maximumRanges = domainSize(campaign.length) / rangeSize;
  const execution = { campaignId: campaign.campaignId, length: campaign.length,
    backend: solveBackend.value, cpuWorkers: solveCpuWorkers.value, intensity: solveIntensity.value };
  if (mode === "count") return { ...execution, mode,
    allowance: validPositiveInput(solveCount, maximumRanges, "Candidate range count").toString(), unitSize: unitSize.toString() };
  const allowance = validPositiveInput(solveAllowance, maximumRanges, "Candidate range allowance").toString();
  if (mode === "schedule") {
    const schedule = { weekdays: [...document.querySelectorAll('input[name="schedule-day"]:checked')].map(day => day.value),
      startTime: solveScheduleStart.value, endTime: solveScheduleEnd.value,
      timeZone: readSavedRunConfiguration()?.scheduleTimeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" };
    if (!schedule.weekdays.length) throw new RangeError("Select at least one day for the schedule");
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(schedule.startTime) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(schedule.endTime) || schedule.startTime === schedule.endTime)
      throw new RangeError("Choose different valid start and end times for the schedule");
    return { ...execution, mode, allowance, unitSize: unitSize.toString(), schedule };
  }
  if (mode === "duration") {
    const unitMs = { minutes: 60_000, hours: 3_600_000, days: 86_400_000, weeks: 604_800_000 }[solveDurationUnit.value];
    if (!unitMs) throw new RangeError("Choose a valid duration unit");
    const durationValue = parsePositiveWholeNumber(solveDuration.value, Math.floor(Number.MAX_SAFE_INTEGER / unitMs), "Duration");
    const durationMs = Number(durationValue) * unitMs;
    return { ...execution, mode, allowance, unitSize: unitSize.toString(), durationMs,
      durationValue: durationValue.toString(), durationUnit: solveDurationUnit.value,
      clientDeadlineAt: new Date(Date.now() + durationMs).toISOString(),
      localDeadlineMono: performance.now() + durationMs };
  }
  if (mode === "deadline") {
    const resolved = resolveFutureLocalTime({ localDate: solveDeadlineDate.value, localTime: solveDeadlineTime.value,
      timeZone: solveTimeZone.value.trim(), ...(solveOffset.value ? { selectedOffset: solveOffset.value } : {}) });
    if (resolved.ambiguous) throw new RangeError("Choose an explicit UTC offset for the repeated local time");
    if (!resolved.utc) throw new RangeError("Choose one of the valid UTC offsets");
    const remaining = resolved.chosen.epochMs - Date.now();
    return { ...execution, mode, allowance, unitSize: unitSize.toString(), deadlineAt: resolved.utc,
      expiresAt: resolved.utc, clientDeadlineAt: resolved.utc,
      deadlineLocalDate: solveDeadlineDate.value, deadlineLocalTime: solveDeadlineTime.value,
      deadlineTimeZone: solveTimeZone.value.trim(), deadlineOffsetMinutes: resolved.chosen.offsetMinutes,
      localDeadlineMono: performance.now() + remaining };
  }
  return { ...execution, mode: "manual", allowance, unitSize: unitSize.toString() };
}

function setLocalDeadlineFromExpiry(runInfo) {
  if (!runInfo?.expiresAt) { localTimeDeadlineMono = null; return; }
  const localDeadline = runInfo.clientDeadlineAt ? Date.parse(runInfo.clientDeadlineAt) : Date.parse(runInfo.expiresAt);
  const remaining = Math.min(Date.parse(runInfo.expiresAt), localDeadline) - Date.now();
  localTimeDeadlineMono = performance.now() + Math.max(0, remaining);
}

function remainingTimeBudgetMs(runInfo = solveRunInfo) {
  if (!runInfo?.expiresAt) return Infinity;
  const wallRemaining = Date.parse(runInfo.expiresAt) - Date.now();
  const monotonicRemaining = localTimeDeadlineMono === null ? wallRemaining : localTimeDeadlineMono - performance.now();
  return Math.floor(Math.min(wallRemaining, monotonicRemaining));
}

async function pauseForLocalExpiry() {
  solvePauseRequested = true;
  if (solveWorker) solveWorker.postMessage({ type: "cancel" });
  solveOutput.textContent = "Time limit reached. No further IDs will be evaluated; any incomplete candidate range remains unsubmitted.";
}

async function checkLocalDeadline() {
  if (!solveRunInfo?.expiresAt) return true;
  if (remainingTimeBudgetMs() > 0) return true;
  await pauseForLocalExpiry();
  return false;
}

function setSolveControls(state) {
  solveButton.disabled = solveRunning || !accountIsSignedIn();
  solveBackend.disabled = solveRunning;
  solveCpuWorkers.disabled = solveRunning;
  solveIntensity.disabled = solveRunning;
  solveLength.disabled = solveRunning || solveCampaigns.length < 2;
  pauseSolveButton.disabled = solvePauseRequested || solveStopRequested || !(solveRunning || state === "active");
  resumeSolveButton.disabled = !accountIsSignedIn() || solveRunning || state !== "paused" || remainingTimeBudgetMs() <= 0;
  stopSolveButton.disabled = !solveRunning && !["created", "active", "paused"].includes(state);
  newSolveRunButton.disabled = !accountIsSignedIn() || solveRunning;
  publishLiveRunState(state);
}

function publishLiveRunState(state = solveRunInfo?.state ?? "idle") {
  const available = scheduledRunActive || solveRunning || state === "paused";
  const displayState = scheduledRunActive && !solveRunning ? "scheduled" : solveRunning ? "running" : state;
  window.dispatchEvent(new CustomEvent("p18:live-run-state", { detail: { available, state: displayState } }));
}

window.addEventListener("p18:request-live-run-state", () => publishLiveRunState());

async function refreshSolveStatus() {
  if (!solveRunInfo) return null;
  const status = await solveRequest(`/api/v1/campaigns/${encodeURIComponent(solveRunInfo.campaignId)}`, undefined, "GET");

  const receiptPage = status.receipts ?? [];
  const evidencePage = status.evidence ?? [];
  const receipts = Array.isArray(receiptPage) ? receiptPage : Array.isArray(receiptPage.items) ? receiptPage.items : [];
  const evidence = Array.isArray(evidencePage) ? evidencePage : Array.isArray(evidencePage.items) ? evidencePage.items : [];
  const receiptById = new Map(receipts.map(receipt => [receipt.submissionId, receipt]));
  const reported = evidence.reduce((sum, item) => {
    const receipt = receiptById.get(item.submissionId);
    return receipt
      ? sum + FIXED_CANDIDATE_RANGE_SIZE : sum;
  }, 0n);
  const received = BigInt(status.submittedCandidates ?? "0");
  const pendingValidation = receipts.filter(receipt => receipt.validation === "pending").length;
  const receiptPageHasMore = !Array.isArray(receiptPage) && Boolean(receiptPage.nextCursor);
  const evidencePageHasMore = !Array.isArray(evidencePage) && Boolean(evidencePage.nextCursor);
  solveOutput.textContent = [
    `Campaign ${solveRunInfo.campaignId} — ${solveRunInfo.state ?? "active"}`,
    solveRunInfo.expiresAt ? `Client stop time (UTC): ${solveRunInfo.expiresAt}` : null,
    `Completed locally: ${solveCompletedLocal}`, `Received: ${received}`,
    `Pending validation in loaded receipts: ${pendingValidation}${receiptPageHasMore ? " (more receipts available)" : ""}`,
    `Reported in loaded evidence: ${reported} candidates (${evidence.length} submissions shown${evidencePageHasMore ? "; more evidence available" : ""})`,
    `Outstanding leases: ${status.outstandingCandidates}`,
    `Receipts shown: ${receipts.length}${receiptPageHasMore ? " (more available)" : ""}`,
  ].join("\n");
  setSolveControls(solveRunInfo.state ?? "active");
  return status;
}

async function loadSavedSolveRun({ quiet = false } = {}) {
  const saved = readSavedSolveRun();
  if (!saved?.runId) return null;
  try {
    const status = await solveRequest(`/api/v1/campaigns/${encodeURIComponent(saved.campaignId)}`, undefined, "GET");
    solveRunInfo = saved;
    if (saved.campaignId && solveCampaigns.some(campaign => campaign.campaignId === saved.campaignId))
      solveLength.value = saved.campaignId;
    if (!readSavedRunConfiguration()) {
      if (saved.mode) solveMode.value = saved.mode;
      if (saved.unitSize) solveUnitSize.value = saved.unitSize;
      solveBackend.value = saved.backend ?? "auto";
      solveCpuWorkers.value = saved.cpuWorkers ?? "auto";
      solveIntensity.value = saved.intensity ?? "balanced";
      if (saved.mode === "count" && saved.allowance) solveCount.value = saved.allowance;
      if (saved.mode && saved.mode !== "count" && saved.allowance) solveAllowance.value = saved.allowance;
      if (saved.mode === "duration" && saved.durationMs) {
        const unit = ["minutes", "hours", "days", "weeks"].includes(saved.durationUnit) ? saved.durationUnit : "minutes";
        const unitMs = { minutes: 60_000, hours: 3_600_000, days: 86_400_000, weeks: 604_800_000 }[unit];
        solveDurationUnit.value = unit;
        solveDuration.value = String(saved.durationValue ?? Math.ceil(saved.durationMs / unitMs));
      }
      if (saved.mode === "deadline") {
        solveDeadlineDate.value = saved.deadlineLocalDate ?? solveDeadlineDate.value;
        solveDeadlineTime.value = saved.deadlineLocalTime ?? solveDeadlineTime.value;
        solveTimeZone.value = saved.deadlineTimeZone ?? solveTimeZone.value;
        solveOffset.value = saved.deadlineOffsetMinutes === undefined ? "" : String(saved.deadlineOffsetMinutes);
        updateDeadlinePreview();
      }
    }
    updateSolveMode();
    solveCompletedLocal = BigInt(saved.completedLocal ?? "0");
    setLocalDeadlineFromExpiry(saved);
    await refreshSolveStatus();
    const now = Date.now();
    const currentAssignment = saved.activeAssignment && Date.parse(saved.activeAssignment.lease?.expiresAt) > now
      ? saved.activeAssignment
      : (saved.pendingAssignments ?? []).find(assignment => Date.parse(assignment.lease?.expiresAt) > now);
    if (currentAssignment) {
      const outstanding = [saved.activeAssignment, ...(saved.pendingAssignments ?? [])]
        .filter(assignment => assignment && Date.parse(assignment.lease?.expiresAt) > now).length;
      const configuredBackend = saved.backend === "cpu"
        ? resolveCpuWorkerCount(saved.cpuWorkers) > 1 ? "cpu-multicore" : "cpu"
        : saved.backend === "gpu" ? "webgpu" : saved.backend ?? "auto";
      const total = BigInt(currentAssignment.interval.endId) - BigInt(currentAssignment.interval.startId);
      publishRangeProgress(currentAssignment, 0n, total, configuredBackend, "received", true, {
        workerCount: configuredBackend === "cpu-multicore" ? resolveCpuWorkerCount(saved.cpuWorkers)
          : configuredBackend === "cpu" ? 1 : undefined,
        allocatedRanges: Number(saved.activeBatchAllocated ?? outstanding),
        rangesRemaining: outstanding,
        restored: true,
      });
    }
    if (!quiet) {
      solveOutput.textContent += "\nSaved run restored. No work starts on reload; choose Start / Continue or Resume to retry outstanding work.";
    }
    return status;
  } catch (error) {
    if (!quiet) solveOutput.textContent = `Saved run could not be restored: ${error.message}`;
    return null;
  }
}

async function createSolveRun(config) {
  await ensureSolveGuest();
  if (config.expiresAt || config.localDeadlineMono !== undefined) {
    const remaining = Math.floor(config.localDeadlineMono - performance.now());
    if (remaining <= 0) throw new RangeError("Time limit elapsed before the run could be created");
  }
  const run = { runId: crypto.randomUUID(), accountId: undefined, campaignId: config.campaignId,
    state: "active", expiresAt: config.expiresAt ?? config.clientDeadlineAt ?? null };
  solveRunInfo = { runId: run.runId, ...config, backend: config.backend ?? solveBackend.value,
    cpuWorkers: config.cpuWorkers ?? solveCpuWorkers.value,
    intensity: config.intensity ?? solveIntensity.value, expiresAt: run.expiresAt, completedLocal: "0", state: "active" };
  delete solveRunInfo.localDeadlineMono;
  localTimeDeadlineMono = config.localDeadlineMono ?? null;
  solveMode.value = config.mode;
  solveLength.value = config.campaignId;
  solveUnitSize.value = config.unitSize;
  solveBackend.value = solveRunInfo.backend;
  solveCpuWorkers.value = solveRunInfo.cpuWorkers;
  solveIntensity.value = solveRunInfo.intensity;
  if (config.mode === "count") solveCount.value = config.allowance;
  else solveAllowance.value = config.allowance;
  if (config.mode === "duration") {
    solveDurationUnit.value = config.durationUnit ?? "minutes";
    solveDuration.value = String(config.durationValue ?? Math.round(config.durationMs / 60_000));
  }
  if (config.mode === "deadline") updateDeadlinePreview();
  updateSolveMode();
  localStorage.setItem(solveRunStorageKey, JSON.stringify(solveRunInfo));
  solveCompletedLocal = 0n;
  await refreshSolveStatus();
  return run;
}

function nextRunConfiguration() {
  const { runId, state, expiresAt, completedLocal, activeRequestId, activeRequestedRanges, activeAssignment, ...config } = solveRunInfo;
  return config;
}

function runSettingsMatch(existing, requested) {
  const keys = ["campaignId", "mode", "allowance", "unitSize", "backend", "cpuWorkers", "intensity", "durationMs", "deadlineAt"];
  return keys.every(key => existing[key] === requested[key]) &&
    JSON.stringify(existing.schedule ?? null) === JSON.stringify(requested.schedule ?? null);
}

async function prepareRunForConfiguration(config) {
  if (!solveRunInfo) return;
  if (["completed", "stopped", "expired"].includes(solveRunInfo.state)) {
    solveRunInfo = undefined;
    localStorage.removeItem(solveRunStorageKey);
    return;
  }
  if (runSettingsMatch(solveRunInfo, config)) return;
  solveRunInfo = undefined;
  localStorage.removeItem(solveRunStorageKey);
  solveOutput.textContent = "Previous run stopped. Starting with the saved configuration.";
}

async function loadSolveCampaigns() {
  const response = await fetch("/api/v1/campaigns", { credentials: "same-origin", cache: "no-store",
    headers: { Accept: "application/protobuf" } });
  if (!response.ok) throw await protobufHttpError(response);
  const value = CampaignListResponse.deserializeBinary(new Uint8Array(await response.arrayBuffer())).toObject();
  if (!Array.isArray(value?.itemsList)) throw new TypeError("Server returned an invalid campaign list");
  solveCampaigns = value.itemsList.map(item => ({ campaignId: item.campaignId, length: item.length,
    evaluator: item.evaluator })).filter(item => typeof item?.campaignId === "string" &&
    Number.isInteger(item.length) && item.length >= 1 && item.length <= 16);
  solveLength.replaceChildren();
  for (const campaign of solveCampaigns) solveLength.add(new Option(`Length ${campaign.length}`, campaign.campaignId));
  const saved = readSavedSolveRun();
  if (saved?.campaignId && !solveCampaigns.some(item => item.campaignId === saved.campaignId) &&
      Number.isInteger(saved.length) && saved.length >= 1 && saved.length <= 16) {
    solveLength.add(new Option(`Saved length ${saved.length} (unavailable for new runs)`, saved.campaignId));
  }
  if (saved?.campaignId && [...solveLength.options].some(option => option.value === saved.campaignId))
    solveLength.value = saved.campaignId;
  else if (solveCampaigns.length) solveLength.value = solveCampaigns[0].campaignId;
  // Campaign length is an implementation detail; volunteers contribute to the
  // single server-selected 7+9 search campaign, never choose a program length.
  document.querySelector("#solve-length-label").hidden = true;
  document.querySelector("#solve-length-help").hidden = true;
  solveLength.disabled = solveCampaigns.length < 2;
  solveButton.disabled = solveCampaigns.length === 0 || !accountIsSignedIn();
  newSolveRunButton.disabled = solveCampaigns.length === 0 || !accountIsSignedIn();
  updateSolveAllowanceLimit();
}

function updateSolveAllowanceLimit() {
  const campaign = solveCampaigns.find(item => item.campaignId === solveLength.value);
  if (!campaign) return;
  const rangeSize = 1n << (4n * BigInt(Math.min(9, campaign.length)));
  const maximumRanges = domainSize(campaign.length) / rangeSize;
  const maximum = maximumRanges.toString();
  solveAllowance.max = maximum;
  solveAllowance.value = solveAllowance.value || maximum;
  const countMaximum = maximumRanges < 65_536n ? maximumRanges : 65_536n;
  solveCount.max = countMaximum.toString();
  if (!/^[0-9]+$/.test(solveCount.value) || BigInt(solveCount.value) > countMaximum)
    solveCount.value = countMaximum.toString();
  if (!/^[0-9]+$/.test(solveAllowance.value) || BigInt(solveAllowance.value) > maximumRanges)
    solveAllowance.value = maximumRanges.toString();
  solveUnitSize.value = FIXED_CANDIDATE_RANGE_SIZE.toString();
  solveUnitSize.disabled = true;
}

solveLength.addEventListener("change", updateSolveAllowanceLimit);

function cpuPoolSessionKey(assignment) {
  return `${assignment.runId}:${assignment.jobId}:${assignment.lease.generation}`;
}

async function runCpuSolveWorkerPool(assignment, remainingMs, deadlineEpochMs, intensity, requestedWorkers) {
  const key = cpuPoolSessionKey(assignment);
  let session = solvePoolSessions.get(key);
  if (!session) {
    const total = BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId);
    const workerCount = resolveCpuWorkerCount(requestedWorkers);
    const desiredChunks = (total + 63n) / 64n;
    const chunkCount = total < BigInt(workerCount) ? Number(total)
      : desiredChunks > BigInt(workerCount * 4) ? workerCount * 4 : Math.max(workerCount, Number(desiredChunks));
    session = { chunks: partitionCandidateInterval(assignment.interval.startId, assignment.interval.endId, chunkCount),
      completed: new Map(), failures: new Map() };
    solvePoolSessions.set(key, session);
  }
  const queue = session.chunks.map((_, index) => index).filter(index => !session.completed.has(index));
  const workers = new Set();
  const active = new Map();
  let settled = false;
  let resolveRun;
  let rejectRun;
  const completion = new Promise((resolve, reject) => { resolveRun = resolve; rejectRun = reject; });
  const maxWorkers = Math.min(resolveCpuWorkerCount(requestedWorkers), queue.length);
  const stopRequested = () => solvePauseRequested || solveStopRequested;
  const resultCount = () => [...session.completed.keys()].reduce((sum, index) => {
    const chunk = session.chunks[index]; return sum + BigInt(chunk.endId) - BigInt(chunk.startId);
  }, 0n);
  const finish = async value => {
    if (settled) return;
    settled = true;
    for (const current of workers) current.terminate();
    workers.clear(); active.clear();
    if (solveWorker === poolControl) solveWorker = undefined;
    if (value?.partialResults) {
      const result = mergeUnitResults(assignment, value.partialResults);
      solvePoolSessions.delete(key);
      resolveRun({ result, backendUsed: maxWorkers > 1 ? "cpu-multicore" : "cpu",
        cpuWorkers: maxWorkers, fallbackReason: null });
    } else resolveRun(value);
  };
  const fail = error => {
    if (settled) return;
    settled = true;
    for (const current of workers) current.terminate();
    workers.clear(); active.clear();
    if (solveWorker === poolControl) solveWorker = undefined;
    rejectRun(error);
  };
  const poolControl = {
    postMessage(message) { for (const current of workers) current.postMessage(message); },
    terminate() { for (const current of workers) current.terminate(); workers.clear(); active.clear(); },
  };
  solveWorker = poolControl;
  const maybeFinish = () => {
    if (settled) return;
    if (stopRequested() && active.size === 0) { void finish(null); return; }
    if (session.completed.size === session.chunks.length) {
      void finish({ partialResults: [...session.completed.values()] }).catch(error => rejectRun(error));
    }
  };
  const updateProgress = () => {
    const completed = resultCount();
    let inFlight = 0n;
    const total = BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId);
    for (const [current, chunkIndex] of active) {
      const progress = current.__progress;
      if (progress) inFlight += BigInt(progress.completed ?? "0");
    }
    const evaluated = completed + inFlight;
    solveOutput.textContent = `CPU WASM · ${workers.size} workers · ${evaluated} / ${total} IDs evaluated locally (not yet submitted)…\n${solveRunInfo.state}`;
    publishRangeProgress(assignment, evaluated, total, maxWorkers > 1 ? "cpu-multicore" : "cpu",
      evaluated >= total ? "complete" : "searching", evaluated >= total, { workerCount: workers.size });
  };
  const dispatch = current => {
    if (settled || stopRequested()) { maybeFinish(); return; }
    const index = queue.shift();
    if (index === undefined) { maybeFinish(); return; }
    active.set(current, index);
    current.__progress = null;
    const chunkAssignment = { ...assignment, interval: session.chunks[index] };
    current.postMessage({ type: "solve-unit", assignment: chunkAssignment,
      poolProtocolVersion: 1, chunkId: index,
      remainingMs: Number.isFinite(remainingMs) ? remainingMs : null, deadlineEpochMs,
      backend: "cpu", intensity });
  };
  const makeWorker = () => {
    const current = new Worker(new URL("./evaluator-worker.js", import.meta.url), { type: "module" });
    workers.add(current);
    current.onmessage = ({ data }) => {
      const index = active.get(current);
      if (data.type === "solve-progress") { current.__progress = data; updateProgress(); return; }
      if (["solve-result", "solve-cancelled", "solve-time-expired"].includes(data.type) &&
          (index === undefined || data.poolProtocolVersion !== 1 || data.chunkId !== index)) return;
      if (data.type === "solve-result") {
        const expected = session.chunks[index];
        if (data.chunkInterval?.startId !== expected.startId || data.chunkInterval?.endId !== expected.endId) {
          fail(new Error("CPU worker returned a result for the wrong candidate chunk"));
          return;
        }
        if (index !== undefined) session.completed.set(index, data);
        active.delete(current);
        updateProgress();
        if (session.completed.size === session.chunks.length) { maybeFinish(); return; }
        dispatch(current);
      } else if (data.type === "solve-cancelled") {
        if (index !== undefined && !session.completed.has(index)) queue.unshift(index);
        active.delete(current);
        if (stopRequested()) maybeFinish(); else dispatch(current);
      } else if (data.type === "solve-time-expired") {
        for (const target of workers) target.postMessage({ type: "cancel" });
        active.delete(current);
        void finish({ expired: true });
      } else if (data.type === "error") {
        if (index !== undefined) {
          const failures = (session.failures.get(index) ?? 0) + 1;
          session.failures.set(index, failures);
          if (failures < 2) queue.unshift(index);
        }
        active.delete(current);
        current.terminate(); workers.delete(current);
        if (stopRequested()) maybeFinish();
        else if (index !== undefined && session.failures.get(index) >= 2) fail(new Error(data.message));
        else if (queue.length || active.size) {
          try { const replacement = makeWorker(); dispatch(replacement); }
          catch (error) { fail(error); }
        } else maybeFinish();
      }
    };
    current.onerror = event => {
      const index = active.get(current);
      if (index !== undefined) {
        const failures = (session.failures.get(index) ?? 0) + 1;
        session.failures.set(index, failures);
        if (failures < 2) queue.unshift(index);
      }
      active.delete(current);
      current.terminate(); workers.delete(current);
      if (stopRequested()) maybeFinish();
      else if (index !== undefined && session.failures.get(index) >= 2) fail(new Error(event.message || "CPU evaluator worker failed twice"));
      else {
        try { const replacement = makeWorker(); dispatch(replacement); }
        catch (error) { fail(error); }
      }
    };
    return current;
  };
  try {
    for (let index = 0; index < maxWorkers; index++) {
      const current = makeWorker();
      dispatch(current);
    }
  } catch (error) {
    fail(error);
  }
  return completion;
}

async function runPrefixReplayWorkerPool(assignment, deadlineEpochMs, requestedBackend, requestedWorkers) {
  if (assignment.length !== 16) throw new RangeError("prefix replay is only available for the length-16 7+9 campaign");
  const key = cpuPoolSessionKey(assignment);
  const workerCount = requestedBackend === "prefix-replay-multicore" ? resolveCpuWorkerCount(requestedWorkers) : 1;
  const freeSuffixNibbles = prefixReplayFreeSuffixNibbles(workerCount);
  let session = solvePoolSessions.get(key);
  if (!session || session.algorithm !== "prefix-replay") {
    session = { algorithm: "prefix-replay", chunks: partitionPrefixReplayInterval(assignment.interval, freeSuffixNibbles),
      completed: new Map() };
    solvePoolSessions.set(key, session);
  } else if (session.chunks[0]?.freeSuffixNibbles !== freeSuffixNibbles) {
    throw new Error("Prefix replay block size changed while an assigned range was paused; resume with the same worker selection.");
  }
  const queue = pendingPrefixReplayBlockIndexes(session.chunks.length, session.completed.keys());
  const workers = new Set();
  const active = new Map();
  let settled = false;
  let resolveRun;
  let rejectRun;
  const completion = new Promise((resolve, reject) => { resolveRun = resolve; rejectRun = reject; });
  const stopRequested = () => solvePauseRequested || solveStopRequested;
  const completedIds = () => [...session.completed.keys()].reduce((sum, index) => {
    const block = session.chunks[index]; return sum + BigInt(block.interval.endId) - BigInt(block.interval.startId);
  }, 0n);
  const terminate = () => { for (const current of workers) current.terminate(); workers.clear(); active.clear(); };
  const finish = async () => {
    if (settled) return;
    settled = true;
    terminate();
    if (solveWorker === poolControl) solveWorker = undefined;
    if (session.completed.size === session.chunks.length) {
      const partials = [...session.completed.values()];
      const result = mergeUnitResults(assignment, partials);
      solvePoolSessions.delete(key);
      resolveRun({ result, backendUsed: workerCount > 1 ? "prefix-replay-multicore" : "prefix-replay-single",
        cpuWorkers: workerCount, fallbackReason: null });
    } else resolveRun(Date.now() >= deadlineEpochMs ? { expired: true } : null);
  };
  const fail = error => {
    if (settled) return;
    settled = true; terminate();
    if (solveWorker === poolControl) solveWorker = undefined;
    rejectRun(error);
  };
  const poolControl = { postMessage() {}, terminate };
  solveWorker = poolControl;
  const maybeFinish = () => {
    if (settled) return;
    if (stopRequested() && active.size === 0) { void finish(); return; }
    if (Date.now() >= deadlineEpochMs && active.size === 0) { void finish(); return; }
    if (session.completed.size === session.chunks.length) void finish().catch(fail);
  };
  const publish = () => {
    const done = completedIds();
    const total = BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId);
    solveOutput.textContent = `Prefix replay WASM · ${workerCount} worker${workerCount === 1 ? "" : "s"} · ${done} / ${total} IDs completed at block boundaries…\n${solveRunInfo.state}`;
    publishRangeProgress(assignment, done, total, workerCount > 1 ? "prefix-replay-multicore" : "prefix-replay-single",
      done === total ? "complete" : "searching", done === total, { workerCount });
  };
  const dispatch = current => {
    if (settled) return;
    const next = takeNextPrefixReplayBlockIndex(queue, { pauseRequested: solvePauseRequested,
      stopRequested: solveStopRequested, deadlineEpochMs });
    if (next.reason) { maybeFinish(); return; }
    const index = next.index;
    const block = session.chunks[index];
    active.set(current, index);
    current.postMessage({ type: "prefix-block", taskId: index, assignment, block, deadlineEpochMs });
  };
  const makeWorker = () => {
    const current = new Worker(new URL("./prefix-replay-worker.js", import.meta.url), { type: "module" });
    workers.add(current);
    current.onmessage = ({ data }) => {
      const index = active.get(current);
      if (index === undefined || data.taskId !== index) return;
      active.delete(current);
      if (data.error) { fail(new Error(data.error)); return; }
      const expected = session.chunks[index];
      if (data.partial?.chunkInterval?.startId !== expected.interval.startId ||
          data.partial?.chunkInterval?.endId !== expected.interval.endId) {
        fail(new Error("Prefix replay worker returned a result for the wrong aligned block")); return;
      }
      session.completed.set(index, data.partial);
      publish();
      if (stopRequested() || Date.now() >= deadlineEpochMs) maybeFinish();
      else dispatch(current);
    };
    current.onerror = event => fail(new Error(event.message || "Prefix replay worker failed"));
    return current;
  };
  try {
    for (let index = 0; index < Math.min(workerCount, queue.length); index++) dispatch(makeWorker());
    if (!queue.length) maybeFinish();
  } catch (error) { fail(error); }
  return completion;
}

async function runSingleSolveWorker(assignment, remainingMs, deadlineEpochMs, backend, intensity) {
  solveWorker?.terminate();
  solveWorker = new Worker(new URL("./evaluator-worker.js", import.meta.url), { type: "module" });
  return new Promise((resolve, reject) => {
    const current = solveWorker;
    current.onmessage = ({ data }) => {
      if (data.type === "solve-progress") {
        if (data.heartbeat) {
          const work = data.phase === "wasm-fallback" ? "Exact CPU checks are still completing this range." : "WebGPU is still processing this range.";
          solveOutput.textContent = `${work}\n${data.completed} / ${data.total} candidates fully checked.\n${solveRunInfo.state}`;
        } else {
          solveOutput.textContent = `Evaluating ${data.completed} / ${data.total} IDs in the assigned candidate range…\n${solveRunInfo.state}`;
        }
        publishRangeProgress(assignment, data.completed, data.total, data.backend ?? backend,
          data.phase ?? "searching", false, { heartbeat: data.heartbeat === true,
            gpuCandidates: data.gpuCandidates, gpuFallbackCandidates: data.gpuFallbackCandidates });
      } else if (data.type === "solve-result") {
        const total = BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId);
        publishRangeProgress(assignment, total, total, data.backend ?? backend, "complete", true);
        solveWorker = undefined;
        current.terminate();
        resolve(data);
      } else if (data.type === "solve-cancelled") {
        solveWorker = undefined;
        current.terminate();
        resolve(null);
      } else if (data.type === "solve-time-expired") {
        solveWorker = undefined;
        current.terminate();
        resolve({ expired: true });
      } else if (data.type === "error") {
        solveWorker = undefined;
        current.terminate();
        reject(new Error(data.message));
      }
    };
    current.onerror = event => {
      solveWorker = undefined;
      current.terminate();
      reject(new Error(event.message));
    };
    current.postMessage({ type: "solve-unit", assignment, remainingMs: Number.isFinite(remainingMs) ? remainingMs : null,
      deadlineEpochMs, backend, intensity });
  });
}

async function runSolveWorker(assignment, remainingMs = Infinity, deadlineEpochMs = null, backend = "auto", intensity = "balanced", cpuWorkers = "auto") {
  if (backend === "prefix-replay-single" || backend === "prefix-replay-multicore")
    return runPrefixReplayWorkerPool(assignment,
      Math.min(deadlineEpochMs ?? Infinity, Number.isFinite(remainingMs) ? Date.now() + remainingMs : Infinity),
      backend, cpuWorkers);
  if (backend === "cpu") {
    if (resolveCpuWorkerCount(cpuWorkers) > 1)
      return runCpuSolveWorkerPool(assignment, remainingMs, deadlineEpochMs, intensity, cpuWorkers);
    return runSingleSolveWorker(assignment, remainingMs, deadlineEpochMs, "cpu", intensity);
  }
  if (backend === "auto") {
    try {
      // Explicit GPU mode makes an unavailable or failed GPU reject here,
      // allowing Auto to move the complete assignment to the CPU pool.
      return await runSingleSolveWorker(assignment, remainingMs, deadlineEpochMs, "gpu", intensity);
    } catch (error) {
      if (resolveCpuWorkerCount(cpuWorkers) > 1)
        return runCpuSolveWorkerPool(assignment, remainingMs, deadlineEpochMs, intensity, cpuWorkers);
      return runSingleSolveWorker(assignment, remainingMs, deadlineEpochMs, "cpu", intensity);
    }
  }
  return runSingleSolveWorker(assignment, remainingMs, deadlineEpochMs, backend, intensity);
}

async function solveLoop(config) {
  if (solveRunning) return;
  solveRunning = true;
  solvePauseRequested = false;
  solveStopRequested = false;
  if (solveRunInfo) {
    solveRunInfo.state = "active";
    localStorage.setItem(solveRunStorageKey, JSON.stringify(solveRunInfo));
  }
  solveButton.textContent = "Working…";
  setSolveControls(solveRunInfo?.state ?? "created");
  try {
    let status = await refreshSolveStatus();
    if (!solveRunInfo) {
      const newConfig = config ?? buildSolveConfig();
      await runStartPreflight(newConfig);
      await createSolveRun(newConfig);
      status = await refreshSolveStatus();
    }
    // Resume any still-active sequential allocation before flushing its partial
    // batch, provided the saved speed plan and 30-minute window still permit it.
    const savedUploads = await getPendingUploads();
    const hasLiveSavedAssignment = [solveRunInfo.activeAssignment, ...(solveRunInfo.pendingAssignments ?? [])]
      .some(assignment => assignment && Date.parse(assignment.lease.expiresAt) > Date.now());
    const canResumeSavedBatch = solveRunInfo?.state === "active" && savedUploads?.length && hasLiveSavedAssignment &&
      solveRunInfo.activeBatchUploadEligible === true && solveRunInfo.activeBatchStartedAt &&
      Date.now() - solveRunInfo.activeBatchStartedAt < DEFAULT_BATCH_PROCESSING_WINDOW_MS &&
      !readSavedRunConfiguration()?.sendResultsImmediately;
    if (!canResumeSavedBatch && !await deliverPendingUpload()) return;
    if (!await checkLocalDeadline()) return;

    while (!solvePauseRequested && !solveStopRequested) {
      if (!await checkLocalDeadline()) break;
      let assignment = solveRunInfo.activeAssignment;
      if (assignment && Date.parse(assignment.lease.expiresAt) <= Date.now()) {
        delete solveRunInfo.activeAssignment;
        assignment = undefined;
      }
      if (!assignment) assignment = solveRunInfo.pendingAssignments?.shift();
      if (assignment) localStorage.setItem(solveRunStorageKey, JSON.stringify(solveRunInfo));
      if (!assignment) {
        const queued = await getPendingUploads();
        if (queued?.length && !await deliverPendingUpload()) return;
        const requestPayload = solveRunInfo.activeRequestId && solveRunInfo.activeRequestedRanges
          ? { requestedRanges: solveRunInfo.activeRequestedRanges,
            batchUploadEligible: solveRunInfo.activeBatchUploadEligible } : await requestedRangesForLease();
        if (requestPayload.requestedRanges < 1) {
          solveOutput.textContent = "Run allowance complete. No further candidate ranges will be requested.";
          break;
        }
        const requestId = solveRunInfo.activeRequestId ?? crypto.randomUUID();
        solveRunInfo.activeRequestId = requestId;
        solveRunInfo.activeRequestedRanges = requestPayload.requestedRanges;
        solveRunInfo.activeBatchUploadEligible = requestPayload.batchUploadEligible;
        localStorage.setItem(solveRunStorageKey, JSON.stringify(solveRunInfo));
        const lease = await solveRequest(`/api/v1/campaigns/${encodeURIComponent(solveRunInfo.campaignId)}/leases`, { ...requestPayload, requestId });
        if (solvePauseRequested || solveStopRequested) break;
        if (lease.status === "leased") {
          if (!Array.isArray(lease.assignments)) throw new Error("Server returned a leased response without an assignments array.");
          delete solveRunInfo.activeRequestId;
          delete solveRunInfo.activeRequestedRanges;
          solveRunInfo.pendingAssignments = lease.assignments.map(value => ({ ...assignmentFromWire(value), runId: solveRunInfo.runId }));
          solveRunInfo.activeBatchAllocated = solveRunInfo.pendingAssignments.length;
          solveRunInfo.activeBatchUploadEligible = requestPayload.batchUploadEligible === true;
          solveRunInfo.activeBatchStartedAt = Date.now();
          assignment = solveRunInfo.pendingAssignments.shift();
          localStorage.setItem(solveRunStorageKey, JSON.stringify(solveRunInfo));
        } else {
        if (lease.status === "waiting") {
          solveOutput.textContent = "Waiting for available lease and verification capacity…";
          await new Promise(resolve => setTimeout(resolve, 250));
          const latest = await refreshSolveStatus();
          if (latest?.outstandingCandidates === "0" && solveRunInfo.activeRequestId === requestId) {
            // The saved request was likely an expired lease after a reload; retry with a fresh stable key.
            delete solveRunInfo.activeRequestId;
            delete solveRunInfo.activeRequestedRanges;
            delete solveRunInfo.activeAssignment;
            localStorage.setItem(solveRunStorageKey, JSON.stringify(solveRunInfo));
          }
          continue;
        }
        if (lease.status === "exhausted") {
          await refreshSolveStatus();
          if (["manual", "schedule"].includes(solveRunInfo.mode) && !solvePauseRequested && !solveStopRequested) {
            solveOutput.textContent += "\nThis run’s allowance is complete. Opening the next run…";
            const nextConfig = nextRunConfiguration();
            await runStartPreflight(nextConfig);
            await createSolveRun(nextConfig);
            continue;
          }
          solveOutput.textContent += "\nAllowance exhausted; no more IDs will be assigned.";
          break;
        }
        throw new Error(`Run cannot lease work: ${lease.status}`);
        }
      }
      if (assignment && Date.parse(assignment.lease.expiresAt) <= Date.now()) {
        delete solveRunInfo.activeAssignment;
        localStorage.setItem(solveRunStorageKey, JSON.stringify(solveRunInfo));
        continue;
      }
      if (assignment?.length === 16) {
        const startId = BigInt(assignment.interval.startId), endId = BigInt(assignment.interval.endId);
        if (startId % FIXED_CANDIDATE_RANGE_SIZE !== 0n || endId - startId !== FIXED_CANDIDATE_RANGE_SIZE)
          throw new Error("Server returned a partial or misaligned assignment. A client must process all nine suffix nibbles for one prefix.");
      }
      solveRunInfo.activeAssignment = assignment;
      localStorage.setItem(solveRunStorageKey, JSON.stringify(solveRunInfo));
      if (!await checkLocalDeadline()) break;
      const from = BigInt(assignment.interval.startId);
      const to = BigInt(assignment.interval.endId);
      solveOutput.textContent = `Assigned ${to - from} IDs (${from}–${to - 1n}); evaluating…`;
      publishRangeProgress(assignment, 0n, to - from,
        resolveConfiguredBackend(solveRunInfo.backend ?? solveBackend.value), "received", true);
      const remaining = remainingTimeBudgetMs();
      if (solvePauseRequested || solveStopRequested) break;
      const leaseDeadlineEpochMs = Date.parse(assignment.lease.expiresAt);
      const runDeadlineEpochMs = solveRunInfo.expiresAt ? Date.parse(solveRunInfo.expiresAt) : Infinity;
      const evaluated = await runSolveWorker(assignment, remaining, Math.min(leaseDeadlineEpochMs, runDeadlineEpochMs),
        resolveConfiguredBackend(solveRunInfo.backend ?? solveBackend.value), solveRunInfo.intensity ?? solveIntensity.value,
        solveRunInfo.cpuWorkers ?? solveCpuWorkers.value);
      if (evaluated?.expired) {
        if (leaseDeadlineEpochMs < runDeadlineEpochMs) {
          delete solveRunInfo.activeAssignment;
          localStorage.setItem(solveRunStorageKey, JSON.stringify(solveRunInfo));
          continue;
        }
        await pauseForLocalExpiry(); break;
      }
      if (Date.now() >= leaseDeadlineEpochMs) {
        delete solveRunInfo.activeAssignment;
        localStorage.setItem(solveRunStorageKey, JSON.stringify(solveRunInfo));
        continue;
      }
      if (!evaluated) {
        if (solveStopRequested || solvePauseRequested) break;
        throw new Error("Candidate-range evaluation was interrupted. The full range remains assigned and can be retried after its lease expires.");
      }
      solveBackendStatus.textContent = evaluated.fallbackReason
        ? `Automatic WebGPU failed (${evaluated.fallbackReason}); the entire assigned candidate range was recomputed on CPU.`
        : `Candidate range completed with ${evaluated.backendUsed === "webgpu" ? "WebGPU" : evaluated.backendUsed === "cpu-multicore" ? `multicore WASM CPU (${evaluated.cpuWorkers} workers)` : evaluated.backendUsed === "prefix-replay-multicore" ? `multicore prefix replay (${evaluated.cpuWorkers} workers)` : evaluated.backendUsed === "prefix-replay-single" ? "single-worker prefix replay" : "WASM CPU"}.`;

      solveCompletedLocal += to - from;
      solveRunInfo.completedLocal = solveCompletedLocal.toString();
      const payload = {
        submissionId: crypto.randomUUID(), assignment,
        result: evaluated.result,
      };
      await putPendingUpload(payload);
      delete solveRunInfo.activeAssignment;
      localStorage.setItem(solveRunStorageKey, JSON.stringify(solveRunInfo));
      const queued = await getPendingUploads();
      const hasMoreAssigned = solveRunInfo.pendingAssignments?.some(next => Date.parse(next.lease.expiresAt) > Date.now());
      const batchWindowElapsed = solveRunInfo.activeBatchStartedAt &&
        Date.now() - solveRunInfo.activeBatchStartedAt >= DEFAULT_BATCH_PROCESSING_WINDOW_MS;
      if (queued?.length && hasMoreAssigned && solveRunInfo.activeBatchUploadEligible && !batchWindowElapsed &&
          !readSavedRunConfiguration()?.sendResultsImmediately &&
          !solvePauseRequested && !solveStopRequested) {
        showUploadQueueMessage(`${queued.length} complete result${queued.length === 1 ? "" : "s"} safely saved; processing the remaining assigned ranges for one batch upload.`);
        continue;
      }
      showUploadQueueMessage(`${queued?.length ?? 1} complete result${queued?.length === 1 ? "" : "s"} safely saved before upload.`);
      if (!await deliverPendingUpload()) break;
      if (hasMoreAssigned) solveRunInfo.activeBatchStartedAt = Date.now();
      else {
        delete solveRunInfo.activeBatchStartedAt;
        delete solveRunInfo.activeBatchUploadEligible;
      }
      localStorage.setItem(solveRunStorageKey, JSON.stringify(solveRunInfo));
      if (solvePauseRequested || solveStopRequested) break;
    }
  } catch (error) {
    solveOutput.textContent = error.message.startsWith("Thank you for offering to help.")
      ? error.message : `Solve controller paused: ${error.message}`;
    switchSolveCpuButton.hidden = solveRunInfo?.backend !== "gpu";
  } finally {
    solveWorker?.terminate(); solveWorker = undefined;
    solveRunning = false;
    solveButton.textContent = "Start / Continue";
    if (solveRunInfo && (solvePauseRequested || solveStopRequested)) {
      solveRunInfo.state = solvePauseRequested ? "paused" : "stopped";
      localStorage.setItem(solveRunStorageKey, JSON.stringify(solveRunInfo));
    }
    const finalStatus = await refreshSolveStatus().catch(() => null);
    if (solvePauseRequested) {
      solveOutput.textContent += solveRunInfo.activeRequestId && finalStatus?.outstandingCandidates !== "0"
        ? "\nPaused. The incomplete lease is retained and Resume will re-evaluate the full candidate range from its beginning."
        : "\nPaused. No additional candidate ranges will be requested until Resume.";
      if (remainingTimeBudgetMs() <= 0) solveOutput.textContent += "\nTime limit reached. No further IDs will be evaluated.";
    }
    if (solveStopRequested)
      solveOutput.textContent += "\nStopped. Any incomplete lease was returned; acknowledged receipts remain recorded.";
    solvePauseRequested = false;
    solveStopRequested = false;
    setSolveControls(solveRunInfo?.state ?? "created");
  }
}

function cancelScheduledRun(message = "Schedule cancelled.") {
  scheduledRunActive = false;
  scheduledRunConfig = undefined;
  clearTimeout(scheduledRunTimer);
  scheduledRunTimer = undefined;
  if (!solveRunning) solveButton.textContent = "Start run";
  solveOutput.textContent = message;
  publishLiveRunState();
}

async function pauseScheduledRun() {
  if (!solveRunInfo || schedulePausePending || solveRunInfo.state !== "active") return;
  schedulePausePending = true;
  solvePauseRequested = true;
  try {
    solveWorker?.postMessage({ type: "cancel" });
    if (!solveRunning) await refreshSolveStatus();
    solveOutput.textContent = "Outside the scheduled window. This run is paused until the next selected time window.";
  } catch (error) {
    solveOutput.textContent = `Could not pause outside the schedule: ${error.message}`;
  } finally {
    schedulePausePending = false;
    if (!solveRunning) solvePauseRequested = false;
  }
}

async function scheduledRunTick() {
  if (!scheduledRunActive || !scheduledRunConfig) return;
  const visible = document.visibilityState === "visible";
  const inWindow = isWithinLocalSchedule(new Date(), scheduledRunConfig.schedule);
  if (!visible || !inWindow) {
    if ((!visible && !solveRunning) || (visible && (solveRunning || solveRunInfo?.state === "active"))) void pauseScheduledRun();
    else if (!solveRunInfo) solveOutput.textContent = "Waiting for the next scheduled window. Keep this page open and visible.";
  } else if (!solveRunning) {
    try {
      await prepareRunForConfiguration(scheduledRunConfig);
      if (!solveRunInfo || ["completed", "stopped", "expired"].includes(solveRunInfo.state)) {
        await runStartPreflight(scheduledRunConfig);
        await createSolveRun(scheduledRunConfig);
      }
      solvePauseRequested = false;
      void solveLoop(solveRunInfo ? undefined : scheduledRunConfig);
    } catch (error) {
      solveOutput.textContent = `Scheduled run could not resume: ${error.message}`;
    }
  }
  if (scheduledRunActive && !solveRunning) solveButton.textContent = "Cancel schedule";
  if (scheduledRunActive) scheduledRunTimer = setTimeout(() => { void scheduledRunTick(); }, 15_000);
}

function startScheduledRun(config) {
  if (scheduledRunActive) return;
  scheduledRunActive = true;
  scheduledRunConfig = config;
  publishLiveRunState();
  solveOutput.textContent = "Schedule activated. Work will start in the next selected time window while this page is visible.";
  void scheduledRunTick();
}

for (const control of [solveBackend, solveCpuWorkers, solveIntensity]) {
  control.addEventListener("change", () => {
    switchSolveCpuButton.hidden = true;
    if (!solveRunInfo || solveRunning) return;
    solveRunInfo.backend = solveBackend.value;
    solveRunInfo.cpuWorkers = solveCpuWorkers.value;
    solveRunInfo.intensity = solveIntensity.value;
    localStorage.setItem(solveRunStorageKey, JSON.stringify(solveRunInfo));
  });
}

switchSolveCpuButton.addEventListener("click", () => {
  if (!solveRunInfo || solveRunning) return;
  solveBackend.value = "cpu";
  solveRunInfo.backend = "cpu";
  localStorage.setItem(solveRunStorageKey, JSON.stringify(solveRunInfo));
  switchSolveCpuButton.hidden = true;
  solveOutput.textContent = "This run is set to WASM CPU. Start / Continue will retry the outstanding assignment on this same run.";
});

solveButton.addEventListener("click", () => {
  if (!accountIsSignedIn()) {
    solveOutput.textContent = "Create an account or sign in before requesting a candidate range.";
    return;
  }
  try {
    if (scheduledRunActive && !solveRunning) {
      cancelScheduledRun("Schedule cancelled. The current run will stay paused.");
      return;
    }
    const config = buildSolveConfig();
    window.dispatchEvent(new Event("p18:navigate-live-run"));
    void (async () => {
      await prepareRunForConfiguration(config);
      if (config.mode === "schedule") {
        startScheduledRun(config);
        return;
      }
      if (solveRunInfo && remainingTimeBudgetMs() <= 0) throw new RangeError("Run time limit has elapsed; no more work will be dispatched");
      if (solveRunInfo?.state === "paused") {
        void solveLoop();
      } else void solveLoop(config);
    })().catch(error => { solveOutput.textContent = `Cannot start run: ${error.message}`; });
  } catch (error) { solveOutput.textContent = `Cannot start run: ${error.message}`; }
});

pauseSolveButton.addEventListener("click", async () => {
  if (!solveRunInfo || solvePauseRequested) return;
  if (scheduledRunActive) cancelScheduledRun("Schedule cancelled. The current run was paused.");
  solvePauseRequested = true;
  pauseSolveButton.disabled = true;
  try {
    if (solveWorker) solveWorker.postMessage({ type: "cancel" });
    if (!solveRunning) await refreshSolveStatus();
    else solveOutput.textContent = "Pausing at the next evaluator slice. The incomplete candidate range stays assigned for explicit retry…";
  } catch (error) { solveOutput.textContent = `Pause failed: ${error.message}`; }
});

resumeSolveButton.addEventListener("click", async () => {
  if (!accountIsSignedIn()) {
    solveOutput.textContent = "Sign in to your account before continuing this search.";
    document.querySelector("#account-options")?.scrollIntoView({ behavior: "smooth", block: "center" });
    return;
  }
  if (!solveRunInfo || solveRunning) return;
  try {
    if (!await checkLocalDeadline()) { await refreshSolveStatus(); return; }
    await solveLoop();
  } catch (error) { solveOutput.textContent = `Resume failed: ${error.message}`; }
});

stopSolveButton.addEventListener("click", () => {
  if (!solveRunInfo) return;
  if (scheduledRunActive) cancelScheduledRun("Schedule cancelled. Stopping this run…");
  solveStopRequested = true;
  stopSolveButton.disabled = true;
  if (solveWorker) {
    solveOutput.textContent = "Stopping at the next evaluator slice; the incomplete candidate range will not be submitted…";
    solveWorker.postMessage({ type: "cancel" });
  }
});

newSolveRunButton.addEventListener("click", async () => {
  if (!accountIsSignedIn()) {
    solveOutput.textContent = "Create an account or sign in before requesting a candidate range.";
    document.querySelector("#account-options")?.scrollIntoView({ behavior: "smooth", block: "center" });
    return;
  }
  if (solveRunning) return;
  try {
    const config = buildSolveConfig();
    await ensureSolveGuest();
    await runStartPreflight(config);
    await createSolveRun(config);
    solveOutput.textContent += "\nNew run created. No work starts until Start / Continue is clicked.";
  } catch (error) { solveOutput.textContent = `Could not create run: ${error.message}`; }
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden" && solveRunning && !solvePauseRequested) {
    solvePauseRequested = true;
    pauseSolveButton.disabled = true;
    if (solveWorker) solveWorker.postMessage({ type: "cancel" });
  } else if (document.visibilityState === "visible" && solveRunInfo?.state === "paused") {
    if (scheduledRunActive) { void scheduledRunTick(); return; }
    void (async () => {
      if (!await checkLocalDeadline()) { await refreshSolveStatus(); return; }
      await refreshSolveStatus();
      solveOutput.textContent += "\nPage is visible. Choose Resume to continue; work does not restart automatically.";
    })();
  }
});

window.addEventListener("online", () => { void deliverPendingUpload(); });
window.addEventListener("offline", () => {
  void getPendingUpload().then(record => {
    if (record) showUploadQueueMessage(`One complete candidate range is safely queued (${record.byteLength} bytes); waiting for a connection.`);
  }).catch(error => showUploadQueueMessage(error.message));
});
void (async () => {
  solveButton.disabled = true;
  newSolveRunButton.disabled = true;
  try { await loadSolveCampaigns(); }
  catch (error) {
    solveOutput.textContent = `Solve campaigns could not be loaded: ${error.message}`;
    newSolveRunButton.disabled = true;
  }
  await loadSavedSolveRun({ quiet: true });
  persistRunConfiguration();
  if ((solveCampaigns.length === 0 || !accountIsSignedIn()) && !solveRunInfo) solveButton.disabled = true;
  await deliverPendingUpload();
})();

function updateSearchBackends() {
  const gpuRequired = Number(document.querySelector("#search-length").value) > 6;
  cpuSearchOption.disabled = gpuRequired;
  if (gpuRequired && document.querySelector("#search-backend").value === "cpu")
    document.querySelector("#search-backend").value = "auto";
}

document.querySelector("#search-length").addEventListener("change", updateSearchBackends);
updateSearchBackends();

start.addEventListener("click", () => {
  try {
    const length = Number(document.querySelector("#length").value);
    const id = parseExactDecimal(document.querySelector("#id").value, "candidate ID").toString();
    decodeProgramId(id, length);
    worker?.terminate();
    worker = new Worker(new URL("./evaluator-worker.js", import.meta.url), { type: "module" });
    workerMode = "evaluate";
    search.disabled = true;
    start.disabled = true;
    cancel.disabled = false;
    output.textContent = `Evaluating length ${length}, candidate ${id}…`;
    worker.onmessage = ({ data }) => {
      if (data.type === "progress") output.textContent = `CPU continuation: ${data.steps} instructions…`;
      if (data.type === "error") output.textContent = `Error: ${data.message}`;
      if (data.type === "result") {
        const meanings = ["halted", "cycled", "pending", "error"];
        output.textContent = JSON.stringify({
          outcome: meanings[data.status] ?? "unknown",
          backend: data.backend,
          steps: data.steps,
          outputCharacters: data.outputCharacters,
          gpu: data.gpu,
        }, null, 2);
      }
      if (data.type === "error" || data.type === "result") {
        worker.terminate(); worker = undefined; workerMode = undefined;
        start.disabled = false; search.disabled = false; cancel.disabled = true;
      }
    };
    worker.postMessage({ type: "evaluate", id, length, backend: document.querySelector("#backend").value,
      gpuBudget: 128, cpuBudget: 250000 });
  } catch (error) { output.textContent = error.message; }
});

search.addEventListener("click", () => {
  const length = Number(document.querySelector("#search-length").value);
  worker?.terminate();
  worker = new Worker(new URL("./evaluator-worker.js", import.meta.url), { type: "module" });
  workerMode = "search";
  start.disabled = true;
  search.disabled = true;
  cancel.disabled = false;
  const backend = document.querySelector("#search-backend").value;
  searchOutput.textContent = `Searching all length ${length} candidates with ${backend}…`;
  worker.onmessage = ({ data }) => {
    if (data.type === "search-progress") {
      searchOutput.textContent = `Searched ${data.processed.toLocaleString()} / ${data.total.toLocaleString()} candidate IDs (${data.rate.toLocaleString()} IDs/s)…`;
    }
    if (data.type === "search-result") {
      searchOutput.textContent = JSON.stringify(data.result, null, 2);
      worker.terminate(); worker = undefined; workerMode = undefined;
      start.disabled = false; search.disabled = false; cancel.disabled = true;
    }
    if (data.type === "error") {
      searchOutput.textContent = `Error: ${data.message}`;
      worker.terminate(); worker = undefined; workerMode = undefined;
      start.disabled = false; search.disabled = false; cancel.disabled = true;
    }
  };
  worker.postMessage({ type: "search", length, chunkSize: 8192, backend });
});

cancel.addEventListener("click", () => {
  worker?.postMessage({ type: "cancel" });
  worker?.terminate(); worker = undefined;
  if (workerMode === "search") searchOutput.textContent = "Search cancelled. Partial results were discarded.";
  else output.textContent = "Cancelled. The candidate was not completed.";
  workerMode = undefined;
  start.disabled = false; cancel.disabled = true;
  search.disabled = false;
});
