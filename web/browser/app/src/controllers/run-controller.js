import { CampaignListResponse } from "../../../protobuf-api.js";
import { assignmentToWire, createRunApi } from "../../../run-api.js";
import { FIXED_CANDIDATE_RANGE_SIZE } from "../../../run-configuration.js";
import { readSavedRunConfiguration, saveRunConfiguration } from "../../../run-configuration-storage.js";
import { planCandidateBatch, DEFAULT_BATCH_PROCESSING_WINDOW_MS, DEFAULT_CANDIDATE_RANGE_LEASE_MS } from "../../../candidate-batch-planner.js";
import { resolveCpuWorkerCount, partitionCandidateInterval, mergeUnitResults } from "../../../cpu-worker-pool.js";
import { isWithinLocalSchedule } from "../../../run-schedule.js";
import { getPendingUploads, putPendingUpload, deletePendingUploads, receiptMatchesPayload } from "../../../upload-queue.js";
import { loadLastSpeedTest } from "../../../speed-test-storage.js";

const LEGACY_RUN_KEYS = ["p18-browser-solve-run-v3", "p18-demo-length-2-run-v2"];
const DEFAULT_MESSAGE = "Ready. Review your saved run configuration, then start.";

function runStorageKey(accountIdentity) {
  return accountIdentity ? `p18-browser-solve-run-v4:${accountIdentity}` : null;
}

function readRun(storage, accountIdentity) {
  const key = runStorageKey(accountIdentity);
  if (!key) return null;
  try {
    const current = JSON.parse(storage?.getItem(key) ?? "null");
    if (current?.ownerIdentity === accountIdentity) return current;
  } catch {}
  return null;
}

function hasLegacyRun(storage) {
  try { return LEGACY_RUN_KEYS.some(key => Boolean(storage?.getItem(key))); } catch { return false; }
}

function safeLocalStorage() {
  try { return globalThis.localStorage; } catch { return undefined; }
}

export function createRunController({ fetchImpl = fetch, WorkerImpl = globalThis.Worker, storage = safeLocalStorage(),
  navigatorImpl = globalThis.navigator, documentImpl = globalThis.document, now = () => Date.now(),
  monotonicNow = () => globalThis.performance?.now?.() ?? now(), timers = globalThis,
  apiImpl = createRunApi({ fetchImpl }), uuid = () => globalThis.crypto.randomUUID(),
  uploadQueue = { getPendingUploads, putPendingUpload, deletePendingUploads, receiptMatchesPayload },
  getSpeedTest = () => loadLastSpeedTest(), runPreflight } = {}) {
  const api = apiImpl;
  let snapshot = { available: false, state: "idle", message: DEFAULT_MESSAGE, technicalMessage: DEFAULT_MESSAGE,
    uploadMessage: "No pending candidate-range upload.", backendMessage: "Automatic tries WebGPU first, then falls back to the configured WASM CPU workers.",
    progress: null, campaigns: [], campaignState: "loading", runInfo: null, accountState: "loading",
    accountIdentity: null,
    running: false, scheduled: false, canPause: false, canResume: false, canStop: false, canSwitchToCpu: false };
  const listeners = new Set();
  const workers = new Set();
  let disposed = false;
  let running = false;
  let pauseRequested = false;
  let stopRequested = false;
  let scheduledConfig = null;
  let scheduleTimer = null;
  let uploadPromise = null;
  let uploadPromiseIdentity = null;
  let initialized = false;
  let deadlineMono = null;
  let completedLocal = 0n;

  const publish = patch => {
    if (disposed) return;
    snapshot = { ...snapshot, ...patch };
    snapshot = { ...snapshot, available: Boolean(snapshot.running || snapshot.scheduled || ["starting", "waiting", "running", "paused", "stopping"].includes(snapshot.state)),
      canPause: Boolean(snapshot.running || ["starting", "active", "waiting", "running"].includes(snapshot.state)),
      canResume: Boolean(snapshot.accountState === "signed-in" && !snapshot.running && ["paused", "failed"].includes(snapshot.state)),
      canStop: Boolean(snapshot.running || snapshot.scheduled || ["created", "active", "starting", "waiting", "running", "paused", "failed"].includes(snapshot.state)),
      canSwitchToCpu: Boolean(snapshot.state === "paused" && snapshot.runInfo?.backend === "gpu") };
    for (const listener of listeners) listener();
  };
  const saveRun = () => {
    const key = runStorageKey(snapshot.runInfo?.ownerIdentity);
    if (!key || snapshot.runInfo.ownerIdentity !== snapshot.accountIdentity) return;
    try { storage?.setItem(key, JSON.stringify(snapshot.runInfo)); } catch {}
  };
  const requireSignedIn = () => {
    if (snapshot.accountState !== "signed-in") throw new Error("Sign in before requesting a candidate range.");
    if (!snapshot.accountIdentity) throw new Error("Your account is still loading. Try again shortly.");
  };
  const ownsCurrentRun = run => Boolean(run?.ownerIdentity && run.ownerIdentity === snapshot.accountIdentity && snapshot.accountState === "signed-in");
  const getRunTimeRemaining = () => {
    const expires = snapshot.runInfo?.expiresAt ? Date.parse(snapshot.runInfo.expiresAt) : Infinity;
    if (!Number.isFinite(expires)) return Infinity;
    const wall = expires - now();
    const monotonic = deadlineMono === null ? wall : deadlineMono - monotonicNow();
    return Math.floor(Math.min(wall, monotonic));
  };
  const isAtLimit = () => {
    const run = snapshot.runInfo;
    if (!run) return false;
    if (Number.isFinite(getRunTimeRemaining()) && getRunTimeRemaining() <= 0) return true;
    if (run.allowance && BigInt(run.completedLocal ?? "0") / FIXED_CANDIDATE_RANGE_SIZE >= BigInt(run.allowance)) return true;
    return false;
  };
  const persistRun = () => { saveRun(); publish({ runInfo: snapshot.runInfo, state: snapshot.runInfo?.state ?? snapshot.state }); };
  const setMessage = message => publish({ message });
  const pauseForRetry = message => {
    if (snapshot.runInfo) { snapshot.runInfo.state = "paused"; saveRun(); }
    publish({ state: "paused", message });
  };

  function makePlan(config, speedTest = getSpeedTest(), server = { maxLeaseDurationMs: DEFAULT_CANDIDATE_RANGE_LEASE_MS }) {
    const elapsedRanges = BigInt(config?.completedLocal ?? "0") / FIXED_CANDIDATE_RANGE_SIZE;
    const remainingRanges = config?.allowance ? Number(BigInt(config.allowance) > elapsedRanges ? BigInt(config.allowance) - elapsedRanges : 0n) : Infinity;
    let remainingTimeMs = config?.expiresAt ? Math.max(0, Date.parse(config.expiresAt) - now()) : Infinity;
    if (config?.mode === "schedule" && config.schedule) {
      const at = new Date(now());
      if (!isWithinLocalSchedule(at, config.schedule)) remainingTimeMs = 0;
      else {
        const toMinute = 60_000 - (at.getSeconds() * 1000 + at.getMilliseconds());
        for (let minute = 0; minute < 24 * 60; minute++) {
          const offset = toMinute + minute * 60_000;
          if (!isWithinLocalSchedule(new Date(at.getTime() + offset), config.schedule)) { remainingTimeMs = Math.min(remainingTimeMs, offset); break; }
        }
      }
    }
    return planCandidateBatch({ speedTest, backend: config?.backend, leaseDurationMs: server.maxLeaseDurationMs || DEFAULT_CANDIDATE_RANGE_LEASE_MS,
      configuredMaximum: Number(readSavedRunConfiguration(storage)?.requestedRanges ?? 5), remainingRanges,
      remainingTimeMs });
  }

  async function refreshStatus() {
    const run = snapshot.runInfo;
    if (!run?.campaignId) return null;
    const status = await api.request(`/api/v1/campaigns/${encodeURIComponent(run.campaignId)}`, undefined, "GET");
    if (snapshot.runInfo !== run || !ownsCurrentRun(run)) return null;
    const completed = BigInt(run.completedLocal ?? "0");
    const received = BigInt(status.submittedCandidates ?? "0");
    const receipts = Array.isArray(status.receipts) ? status.receipts : [];
    const pendingValidation = receipts.filter(receipt => receipt.validation === "pending").length;
    publish({ technicalMessage: [`Campaign ${run.campaignId} — ${run.state ?? "active"}`,
      run.expiresAt ? `Client stop time (UTC): ${run.expiresAt}` : null,
      `Completed locally: ${completed}`, `Received: ${received}`,
      `Pending validation in loaded receipts: ${pendingValidation}`,
      `Outstanding leases: ${status.outstandingCandidates}`, `Receipts shown: ${receipts.length}`].filter(Boolean).join("\n") });
    return status;
  }

  async function deliverUploads(accountIdentity = snapshot.accountIdentity) {
    if (snapshot.accountState !== "signed-in" || !accountIdentity || accountIdentity !== snapshot.accountIdentity) return false;
    if (uploadPromise && uploadPromiseIdentity === accountIdentity) return uploadPromise;
    const currentPromise = (async () => {
      let records;
      try {
        const pending = await uploadQueue.getPendingUploads(accountIdentity);
        if (accountIdentity !== snapshot.accountIdentity || snapshot.accountState !== "signed-in") return false;
        records = readSavedRunConfiguration(storage)?.sendResultsImmediately ? pending?.slice(0, 1) : pending;
        if (!records?.length) { publish({ uploadMessage: "No pending candidate-range upload." }); return true; }
        if (navigatorImpl?.onLine === false) {
          publish({ uploadMessage: `${records.length} complete candidate range${records.length === 1 ? " is" : "s are"} safely queued; waiting for a connection.` });
          return false;
        }
        const campaignId = records[0].payload.assignment.campaignId;
        publish({ uploadMessage: `Uploading ${records.length} saved candidate-range result${records.length === 1 ? "" : "s"} in one batch request…` });
        const response = await api.request(`/api/v1/campaigns/${encodeURIComponent(campaignId)}/results:batch`, {
          submissions: records.map(record => ({ ...record.payload, assignment: assignmentToWire(record.payload.assignment) })),
        });
        if (accountIdentity !== snapshot.accountIdentity || snapshot.accountState !== "signed-in") return false;
        if (!Array.isArray(response.outcomes) || response.outcomes.length !== records.length)
          throw new Error("Server acknowledgement did not include every saved result; evidence remains queued");
        const byId = new Map(response.outcomes.map(item => [item.submissionId, item]));
        const accepted = [];
        for (const record of records) {
          const outcome = byId.get(record.submissionId);
          if (!outcome) throw new Error("Server acknowledgement did not match a saved result; evidence remains queued");
          if (["accepted", "already_recorded"].includes(outcome.status)) {
            if (!uploadQueue.receiptMatchesPayload(outcome.receipt, record.payload))
              throw new Error(`Server acknowledgement did not match saved result ${record.submissionId}; evidence remains queued`);
            accepted.push(record.submissionId);
          } else publish({ uploadMessage: `Candidate range ${record.submissionId} was rejected (${outcome.errorCode || "unknown_error"}); its evidence remains stored locally.` });
        }
        if (accepted.length) await uploadQueue.deletePendingUploads(accepted, accountIdentity);
        if (accepted.length === records.length) publish({ uploadMessage: `Durable server receipt recorded for ${accepted.length} candidate-range result${accepted.length === 1 ? "" : "s"}; validation is pending.` });
        await refreshStatus().catch(() => null);
        return accepted.length === records.length;
      } catch (error) {
        if (accountIdentity !== snapshot.accountIdentity || snapshot.accountState !== "signed-in") return false;
        publish({ uploadMessage: `Upload remains queued locally${records?.length ? ` (${records.length} results)` : ""}; no new candidate range will be leased: ${error.message}` });
        return false;
      }
    })();
    uploadPromise = currentPromise;
    uploadPromiseIdentity = accountIdentity;
    try { return await currentPromise; }
    finally {
      if (uploadPromise === currentPromise) { uploadPromise = null; uploadPromiseIdentity = null; }
    }
  }

  function updateProgress(assignment, completed, total, backend, phase = "searching", extra = {}) {
    if (!snapshot.runInfo || assignment.runId !== snapshot.runInfo.runId || !ownsCurrentRun(snapshot.runInfo)) return;
    const pending = (snapshot.runInfo?.pendingAssignments ?? []).filter(item => Date.parse(item.lease.expiresAt) > now()).length;
    const current = Boolean(snapshot.runInfo?.activeAssignment) && phase !== "complete";
    const prefix = assignment.prefix ?? (assignment.length === 16 ? (BigInt(assignment.interval.startId) >> 36n).toString(16).padStart(7, "0") : undefined);
    const rangeKey = `${assignment.runId ?? snapshot.runInfo?.runId}:${assignment.jobId}:${assignment.lease.generation}`;
    const sameRange = snapshot.progress?.rangeKey === rangeKey;
    const previous = sameRange ? snapshot.progress.history ?? [] : [];
    const sample = { completed: String(completed), updatedAt: now() };
    const history = previous.at(-1)?.completed === sample.completed ? previous : [...previous, sample].slice(-60);
    const reportedElapsed = Number(extra.elapsedSeconds);
    const startedAt = sameRange ? snapshot.progress.startedAt
      : Number.isFinite(reportedElapsed) && reportedElapsed > 0 ? sample.updatedAt - reportedElapsed * 1000 : sample.updatedAt;
    publish({ progress: { rangeKey, history, startedAt,
      prefix, allocatedRanges: Number(snapshot.runInfo?.activeBatchAllocated ?? (pending + Number(current))),
      rangesRemaining: pending + Number(current), completed: String(completed), total: String(total), backend, phase,
      updatedAt: now(), ...extra } });
  }

  function evaluate(assignment, backend, intensity, cpuWorkers, remainingMs, deadlineEpochMs) {
    const workerCount = backend === "cpu" ? resolveCpuWorkerCount(cpuWorkers) : 1;
    if (workerCount === 1) return evaluateSingle(assignment, backend, intensity, remainingMs, deadlineEpochMs);
    return evaluateCpuPool(assignment, workerCount, intensity, remainingMs, deadlineEpochMs);
  }

  // A URL relative to this module would make Vite copy the worker without the files it imports.
  function createWorker() { return new WorkerImpl("/evaluator-worker.js", { type: "module" }); }
  function evaluateSingle(assignment, backend, intensity, remainingMs, deadlineEpochMs) {
    const current = createWorker(); workers.add(current);
    return new Promise((resolve, reject) => {
      const finish = value => { workers.delete(current); current.terminate(); resolve(value); };
      current.onmessage = ({ data }) => {
        if (data.type === "solve-progress") updateProgress(assignment, data.completed, data.total, data.backend ?? backend,
          data.phase ?? "searching", { heartbeat: data.heartbeat === true, gpuCandidates: data.gpuCandidates,
            gpuFallbackCandidates: data.gpuFallbackCandidates, rate: data.rate, elapsedSeconds: data.elapsedSeconds });
        else if (data.type === "solve-result") {
          const total = BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId);
          updateProgress(assignment, total, total, data.backend ?? backend, "complete");
          finish(data);
        } else if (data.type === "solve-cancelled") finish(null);
        else if (data.type === "solve-time-expired") finish({ expired: true });
        else if (data.type === "error") { workers.delete(current); current.terminate(); reject(new Error(data.message)); }
      };
      current.onerror = error => { workers.delete(current); current.terminate(); reject(new Error(error.message || "Evaluator worker failed")); };
      current.postMessage({ type: "solve-unit", assignment, remainingMs: Number.isFinite(remainingMs) ? remainingMs : null,
        deadlineEpochMs, backend, intensity, progressIntervalMs: 5_000 });
    });
  }

  function evaluateCpuPool(assignment, workerCount, intensity, remainingMs, deadlineEpochMs) {
    const chunks = partitionCandidateInterval(assignment.interval.startId, assignment.interval.endId, workerCount);
    const partials = [];
    let completed = 0n;
    const total = BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId);
    return new Promise((resolve, reject) => {
      let remaining = chunks.length;
      const finish = () => {
        for (const worker of [...workers]) { worker.postMessage({ type: "cancel" }); worker.terminate(); workers.delete(worker); }
      };
      chunks.forEach((interval, index) => {
        const current = createWorker(); workers.add(current);
        current.onmessage = ({ data }) => {
          if (data.type === "solve-progress") {
            const aggregate = completed + BigInt(data.completed ?? "0");
            updateProgress(assignment, aggregate, total, "cpu-multicore", "searching", { workerCount });
          } else if (data.type === "solve-result") {
            partials.push(data); completed += BigInt(interval.endId) - BigInt(interval.startId);
            workers.delete(current); current.terminate(); remaining--;
            updateProgress(assignment, completed, total, "cpu-multicore", remaining ? "searching" : "complete", { workerCount });
            if (!remaining) {
              try { resolve({ type: "solve-result", result: mergeUnitResults(assignment, partials), backendUsed: "cpu-multicore", cpuWorkers: workerCount }); }
              catch (error) { finish(); reject(error); }
            }
          } else if (data.type === "solve-cancelled") { finish(); resolve(null); }
          else if (data.type === "solve-time-expired") { finish(); resolve({ expired: true }); }
          else if (data.type === "error") { finish(); reject(new Error(data.message)); }
        };
        current.onerror = error => { finish(); reject(new Error(error.message || "CPU worker failed")); };
        current.postMessage({ type: "solve-unit", assignment: { ...assignment, interval }, poolProtocolVersion: 1,
          chunkId: index, remainingMs: Number.isFinite(remainingMs) ? remainingMs : null, deadlineEpochMs,
          backend: "cpu", intensity });
      });
    });
  }

  async function evaluateAssignment(assignment) {
    const run = snapshot.runInfo;
    const remaining = getRunTimeRemaining();
    const leaseDeadline = Date.parse(assignment.lease.expiresAt);
    const runDeadline = run.expiresAt ? Date.parse(run.expiresAt) : Infinity;
    const backend = run.backend ?? "auto";
    const runCpu = () => evaluate(assignment, "cpu", run.intensity ?? "balanced", run.cpuWorkers ?? "auto", remaining, Math.min(leaseDeadline, runDeadline));
    if (backend === "cpu") return runCpu();
    try {
      return await evaluate(assignment, "gpu", run.intensity ?? "balanced", "1", remaining, Math.min(leaseDeadline, runDeadline));
    } catch (error) {
      if (backend === "gpu") throw error;
      const result = await runCpu();
      return { ...result, fallbackReason: error.message };
    }
  }

  async function loop(config, preflight) {
    if (running || disposed) return;
    requireSignedIn();
    const loopIdentity = snapshot.accountIdentity;
    running = true; pauseRequested = false; stopRequested = false;
    let failed = false;
    if (snapshot.runInfo) { snapshot.runInfo.state = "active"; persistRun(); }
    publish({ running: true, state: "starting", message: "Starting your browser's search…" });
    try {
      if (!snapshot.runInfo) {
        if (!config) throw new Error("Run settings are missing. Return to Run setup and start again.");
        const speedTest = getSpeedTest();
        const serverConfig = await api.reservationConfig();
        let ready = preflight ?? { result: speedTest, plan: makePlan(config, speedTest, serverConfig) };
        if (!ready?.result?.recommendedBackend && !ready?.result?.fastestBackend) {
          if (runPreflight) ready = await runPreflight(config, serverConfig);
        }
        if (ready?.result && !ready.plan) ready = { ...ready, plan: makePlan(config, ready.result, serverConfig) };
        if (!ready?.result || !ready?.plan?.batchSize) throw new Error("The speed test could not find a usable evaluator or safe candidate-range batch.");
        const result = ready.result;
        if (config.backend === "auto") config.backend = result.recommendedBackend === "gpu" ? "auto" : "cpu";
        if (config.backend !== "gpu") config.cpuWorkers = result.fastestCpuBackend === "cpu-multicore" ? String(result.cpuWorkers) : "1";
        config.requestedRanges = ready.plan.batchSize;
        config.batchUploadEligible = ready.plan.batchUploadEligible;
        const run = { runId: uuid(), ...config, ownerIdentity: loopIdentity, state: "active", completedLocal: "0",
          expiresAt: config.deadlineAt ?? config.clientDeadlineAt ?? null };
        delete run.localDeadlineMono;
        snapshot.runInfo = run; completedLocal = 0n;
        deadlineMono = Number.isFinite(config.localDeadlineMono) ? config.localDeadlineMono : null;
        persistRun();
      }
      await refreshStatus().catch(() => null);
      if (!await deliverUploads(loopIdentity)) {
        if (loopIdentity === snapshot.accountIdentity) pauseForRetry("The saved result is waiting for a durable server receipt. Resume after the upload succeeds.");
        return;
      }
      while (!pauseRequested && !stopRequested && !disposed) {
        if (loopIdentity !== snapshot.accountIdentity || snapshot.accountState !== "signed-in") break;
        if (isAtLimit()) { setMessage("Run limit reached. No further candidate ranges will be requested."); break; }
        let assignment = snapshot.runInfo.activeAssignment;
        if (assignment && Date.parse(assignment.lease.expiresAt) <= now()) {
          delete snapshot.runInfo.activeAssignment; assignment = null; persistRun();
        }
        if (!assignment) assignment = snapshot.runInfo.pendingAssignments?.shift();
        if (!assignment) {
          const pending = await uploadQueue.getPendingUploads(loopIdentity);
          if (loopIdentity !== snapshot.accountIdentity || snapshot.accountState !== "signed-in") break;
          if (pending?.length && !await deliverUploads(loopIdentity)) break;
          const server = await api.reservationConfig();
          const plan = makePlan(snapshot.runInfo, getSpeedTest(), server);
          if (!plan.batchSize) throw new Error("No complete range fits the current run limits. Adjust your run settings or rerun the device speed check.");
          const requestId = snapshot.runInfo.activeRequestId ?? uuid();
          snapshot.runInfo.activeRequestId = requestId;
          snapshot.runInfo.activeRequestedRanges = plan.batchSize;
          saveRun();
          publish({ state: "waiting", message: "Requesting the next candidate range…" });
          const lease = await api.request(`/api/v1/campaigns/${encodeURIComponent(snapshot.runInfo.campaignId)}/leases`,
            { requestedRanges: plan.batchSize, requestId });
          if (pauseRequested || stopRequested || loopIdentity !== snapshot.accountIdentity || snapshot.accountState !== "signed-in") break;
          if (lease.status === "waiting") {
            setMessage("Waiting for an available candidate range…");
            await new Promise(resolve => timers.setTimeout(resolve, 250));
            continue;
          }
          if (lease.status === "exhausted") { snapshot.runInfo.state = "completed"; saveRun(); setMessage("The campaign has no more candidate ranges to allocate."); break; }
          if (lease.status !== "leased" || !lease.assignments?.length) throw new Error(`Run cannot lease work: ${lease.status}`);
          delete snapshot.runInfo.activeRequestId; delete snapshot.runInfo.activeRequestedRanges;
          snapshot.runInfo.pendingAssignments = lease.assignments.map(value => {
            const item = { ...value, runId: snapshot.runInfo.runId };
            if (item.campaignId !== snapshot.runInfo.campaignId || item.length !== 16 || !item.lease?.token ||
                !Number.isFinite(Date.parse(item.lease.expiresAt)) || !item.evaluator?.buildId || !item.evaluator?.semanticsRevision)
              throw new Error("Server returned an invalid candidate-range assignment.");
            const size = BigInt(item.interval?.endId ?? "0") - BigInt(item.interval?.startId ?? "0");
            if (size !== FIXED_CANDIDATE_RANGE_SIZE || BigInt(item.interval.startId) % FIXED_CANDIDATE_RANGE_SIZE !== 0n)
              throw new Error("Server returned a partial or misaligned candidate range.");
            return item;
          });
          snapshot.runInfo.activeBatchAllocated = snapshot.runInfo.pendingAssignments.length;
          snapshot.runInfo.activeBatchUploadEligible = plan.batchUploadEligible;
          snapshot.runInfo.activeBatchStartedAt = now();
          assignment = snapshot.runInfo.pendingAssignments.shift();
        }
        if (pauseRequested || stopRequested) break;
        const expectedSize = BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId);
        if (assignment.length === 16 && (expectedSize !== FIXED_CANDIDATE_RANGE_SIZE || BigInt(assignment.interval.startId) % FIXED_CANDIDATE_RANGE_SIZE !== 0n))
          throw new Error("Server returned a partial or misaligned assignment.");
        snapshot.runInfo.activeAssignment = assignment; saveRun();
        publish({ state: "running" });
        updateProgress(assignment, 0, expectedSize, snapshot.runInfo.backend ?? "auto", "received");
        setMessage(`Your browser received candidate range ${assignment.prefix ?? ""}.`);
        const evaluated = await evaluateAssignment(assignment);
        if (loopIdentity !== snapshot.accountIdentity || snapshot.accountState !== "signed-in") break;
        if (evaluated?.expired) { delete snapshot.runInfo.activeAssignment; saveRun(); continue; }
        if (!evaluated) break;
        const result = evaluated.result ?? (evaluated.partialResults ? mergeUnitResults(assignment, evaluated.partialResults) : null);
        if (!result) throw new Error("The worker did not return a complete candidate-range result.");
        publish({ backendMessage: evaluated.fallbackReason
          ? `Automatic WebGPU failed (${evaluated.fallbackReason}); the full range was recomputed on CPU.`
          : `Candidate range completed with ${evaluated.backendUsed === "webgpu" ? "WebGPU" : evaluated.backendUsed === "cpu-multicore" ? `multicore WASM CPU (${evaluated.cpuWorkers} workers)` : "WASM CPU"}.` });
        completedLocal += expectedSize;
        snapshot.runInfo.completedLocal = completedLocal.toString();
        await uploadQueue.putPendingUpload({ submissionId: uuid(), assignment, result }, loopIdentity);
        delete snapshot.runInfo.activeAssignment; saveRun();
        publish({ message: "Work received. Your completed range is saved and being sent to the campaign." });
        const hasMore = snapshot.runInfo.pendingAssignments?.some(item => Date.parse(item.lease.expiresAt) > now());
        const savedConfig = readSavedRunConfiguration(storage);
        const canBatch = hasMore && snapshot.runInfo.activeBatchUploadEligible &&
          now() - snapshot.runInfo.activeBatchStartedAt < DEFAULT_BATCH_PROCESSING_WINDOW_MS && !savedConfig?.sendResultsImmediately && !pauseRequested && !stopRequested;
        if (canBatch) continue;
        if (!await deliverUploads(loopIdentity)) {
          if (loopIdentity === snapshot.accountIdentity) pauseForRetry("The completed result remains saved on this device until the server confirms its receipt.");
          break;
        }
        if (hasMore) snapshot.runInfo.activeBatchStartedAt = now();
        else { delete snapshot.runInfo.activeBatchStartedAt; delete snapshot.runInfo.activeBatchUploadEligible; }
        saveRun();
      }
    } catch (error) {
      if (loopIdentity === snapshot.accountIdentity) {
        failed = true;
        if (snapshot.runInfo) { snapshot.runInfo.state = "paused"; saveRun(); }
        publish({ state: "failed", message: `Run paused: ${error.message}` });
      }
    } finally {
      running = false;
      const stillOwner = loopIdentity === snapshot.accountIdentity && snapshot.accountState === "signed-in";
      if (stillOwner && snapshot.runInfo && (pauseRequested || stopRequested)) {
        snapshot.runInfo.state = pauseRequested ? "paused" : "stopped";
        saveRun();
      }
      if (stillOwner) await refreshStatus().catch(() => null);
      if (stillOwner && snapshot.runInfo && isAtLimit() && !pauseRequested && !stopRequested) {
        snapshot.runInfo.state = "completed"; saveRun();
      }
      if (stillOwner) publish({ running: false, state: failed ? "failed" : snapshot.runInfo?.state ?? "idle",
        ...(snapshot.scheduled ? { message: "Schedule is active. This page will start work during the selected window." } : {}) });
      else publish({ running: false, state: snapshot.runInfo?.state ?? "idle" });
      pauseRequested = false; stopRequested = false;
    }
  }

  function cancelWorkers() { for (const worker of workers) worker.postMessage({ type: "cancel" }); }
  async function initialize() {
    if (disposed) return snapshot;
    try {
      const response = await fetchImpl("/api/v1/campaigns", { credentials: "same-origin", cache: "no-store", headers: { Accept: "application/protobuf" } });
      if (!response.ok) throw new Error(`Server returned ${response.status}`);
      if (response.headers.get("content-type")?.split(";", 1)[0]?.toLowerCase() !== "application/protobuf") throw new Error("Server returned an invalid campaign response");
      const value = CampaignListResponse.deserializeBinary(new Uint8Array(await response.arrayBuffer())).toObject();
      const campaigns = value.itemsList.map(item => ({ campaignId: item.campaignId, length: item.length, evaluator: item.evaluator }));
      publish({ campaigns, campaignState: campaigns.length ? "ready" : "empty" });
    } catch (error) { publish({ campaigns: [], campaignState: "unavailable", message: `Campaign settings are unavailable: ${error.message}` }); }
    initialized = true;
    restoreForCurrentAccount();
    documentImpl?.addEventListener("visibilitychange", onVisibilityChange);
    navigatorImpl?.serviceWorker?.addEventListener?.("message", onWakeMessage);
    globalThis.addEventListener?.("online", onOnline);
    globalThis.addEventListener?.("offline", onOffline);
    return snapshot;
  }

  function restoreForCurrentAccount() {
    const identity = snapshot.accountIdentity;
    if (!initialized || snapshot.accountState !== "signed-in" || !identity) return;
    if (snapshot.runInfo?.ownerIdentity === identity) return;
    const saved = readRun(storage, identity);
    if (saved?.runId) {
      if (saved.ownerIdentity !== identity) return;
      const restored = { ...saved, state: ["completed", "stopped", "expired"].includes(saved.state) ? saved.state : "paused" };
      snapshot.runInfo = restored; completedLocal = BigInt(restored.completedLocal ?? "0");
      if (restored.expiresAt) deadlineMono = monotonicNow() + Math.max(0, Date.parse(restored.expiresAt) - now());
      if (restored.state !== saved.state) { saveRun(); }
      publish({ runInfo: restored, state: restored.state, message: "Saved run restored. Choose Resume to continue; work does not restart automatically." });
      void refreshStatus().catch(error => {
        if (snapshot.accountIdentity === identity) setMessage(`Saved run restored. Status is temporarily unavailable: ${error.message}`);
      });
      const current = restored.activeAssignment ?? restored.pendingAssignments?.[0];
      if (current) updateProgress(current, "0", BigInt(current.interval.endId) - BigInt(current.interval.startId), restored.backend ?? "auto", "received", { restored: true });
    } else {
      publish({ runInfo: null, progress: null, state: "idle",
        message: hasLegacyRun(storage)
          ? "A saved run from before account-specific storage was found. It was preserved and will not be resumed under this account."
          : DEFAULT_MESSAGE });
    }
    void deliverUploads(identity);
  }
  function onWakeMessage() { void deliverUploads(snapshot.accountIdentity); }
  function onOnline() { void deliverUploads(snapshot.accountIdentity); }
  function onOffline() {
    const identity = snapshot.accountIdentity;
    if (!identity || snapshot.accountState !== "signed-in") return;
    void uploadQueue.getPendingUploads(identity).then(records => {
      if (identity === snapshot.accountIdentity && records?.length)
        publish({ uploadMessage: `${records.length} complete candidate-range result${records.length === 1 ? "" : "s"} safely queued; waiting for a connection.` });
    }).catch(() => {});
  }
  function onVisibilityChange() {
    if (documentImpl?.visibilityState === "hidden" && running && !pauseRequested) { pauseRequested = true; cancelWorkers(); }
    else if (documentImpl?.visibilityState === "visible" && snapshot.scheduled) void scheduleTick();
    else if (documentImpl?.visibilityState === "visible" && snapshot.state === "paused") setMessage("Page is visible. Choose Resume to continue; work does not restart automatically.");
  }
  async function scheduleTick() {
    if (!scheduledConfig || disposed) return;
    const inWindow = documentImpl?.visibilityState !== "hidden" && isWithinLocalSchedule(new Date(now()), scheduledConfig.schedule);
    if (!inWindow) {
      if (running && !pauseRequested) { pauseRequested = true; cancelWorkers(); }
      else if (!running) publish({ scheduled: true, state: "scheduled", message: "Waiting for the next selected schedule window. Keep this page open and visible." });
    } else if (!running) {
      if (snapshot.runInfo?.state === "paused") void loop();
      else void loop(scheduledConfig, scheduledPreflight);
    }
    if (scheduleTimer !== null) timers.clearTimeout(scheduleTimer);
    scheduleTimer = timers.setTimeout(() => { void scheduleTick(); }, 15_000);
  }
  let scheduledPreflight = null;
  function setAccountState(accountState, accountIdentity) {
    const identity = accountState === "signed-in" && typeof accountIdentity === "string" ? accountIdentity : null;
    const changed = identity !== snapshot.accountIdentity || accountState !== snapshot.accountState;
    if (!changed) return;
    if (running) { pauseRequested = true; cancelWorkers(); }
    scheduledConfig = null; scheduledPreflight = null;
    if (scheduleTimer !== null) { timers.clearTimeout(scheduleTimer); scheduleTimer = null; }
    uploadPromise = null; uploadPromiseIdentity = null;
    publish({ accountState, accountIdentity: identity, runInfo: null, progress: null,
      running, scheduled: false, state: "idle", message: DEFAULT_MESSAGE,
      uploadMessage: "No pending candidate-range upload." });
    restoreForCurrentAccount();
  }
  async function start(config, preflight) {
    requireSignedIn();
    if (running) return;
    if (snapshot.runInfo && ["completed", "stopped", "expired"].includes(snapshot.runInfo.state)) {
      try { storage?.removeItem(runStorageKey(snapshot.accountIdentity)); } catch {}
      snapshot.runInfo = null;
    }
    if (snapshot.runInfo && config && snapshot.runInfo.campaignId !== config.campaignId) snapshot.runInfo = null;
    if (config?.mode === "schedule") {
      scheduledConfig = config;
      scheduledPreflight = preflight;
      publish({ scheduled: true, state: "scheduled" });
      await scheduleTick();
      return;
    }
    void loop(config, preflight);
  }
  async function resume() { requireSignedIn(); if (!running && snapshot.runInfo) void loop(); }
  async function pause() {
    if (!snapshot.runInfo || pauseRequested || stopRequested) return;
    pauseRequested = true; cancelWorkers();
    if (!running) { snapshot.runInfo.state = "paused"; saveRun(); publish({ state: "paused", message: "Paused. No additional candidate ranges will be requested until you resume." }); }
    else publish({ state: "stopping", message: "Pausing at the next evaluator slice. The incomplete candidate range stays assigned for retry…" });
  }
  async function stop() {
    if (!snapshot.runInfo && !scheduledConfig) return;
    stopRequested = true; pauseRequested = false; cancelWorkers();
    scheduledConfig = null; scheduledPreflight = null;
    if (scheduleTimer !== null) { timers.clearTimeout(scheduleTimer); scheduleTimer = null; }
    publish({ scheduled: false, ...(running ? { state: "stopping", message: "Stopping after the current evaluator slice…" } : {}) });
    if (!running && snapshot.runInfo) { snapshot.runInfo.state = "stopped"; saveRun(); publish({ state: "stopped", message: "Stopped. Any incomplete lease was returned; saved receipts remain queued." }); }
    else if (!running) publish({ state: "stopped", message: "Schedule stopped. No candidate range was requested." });
  }
  async function switchToCpu() {
    if (!snapshot.runInfo || running) return;
    snapshot.runInfo.backend = "cpu"; saveRun();
    publish({ runInfo: snapshot.runInfo, backendMessage: "This run is set to WASM CPU. Resume will retry the outstanding assignment on this run." });
  }
  function dispose() {
    if (disposed) return;
    disposed = true; pauseRequested = true; cancelWorkers();
    if (scheduleTimer !== null) timers.clearTimeout(scheduleTimer);
    scheduledConfig = null; scheduledPreflight = null;
    documentImpl?.removeEventListener("visibilitychange", onVisibilityChange);
    globalThis.removeEventListener?.("online", onOnline); globalThis.removeEventListener?.("offline", onOffline);
    listeners.clear();
  }
  return { subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    getSnapshot: () => snapshot, initialize, setAccountState, start, resume, pause, stop, switchToCpu,
    refreshStatus, dispose };
}
