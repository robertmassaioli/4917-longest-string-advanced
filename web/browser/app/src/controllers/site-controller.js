import { runDeviceDetection, runSpeedTest } from "./device-detection-controller.js";
import { encodeErrorDiagnostic } from "./error-diagnostic.js";

const initialState = {
  account: { state: "loading" },
  campaigns: { state: "loading", items: [] },
  leaderboard: { state: "loading", rows: [] },
  device: { state: "idle", result: null, error: "" },
  speedTest: { state: "idle", result: null, error: "" },
  unsupported: false,
};

export function createSiteController({ fetchImpl = fetch, WorkerImpl = Worker, onDeviceProgress } = {}) {
  let state = structuredClone(initialState);
  let listeners = new Set();
  let cancelled = false;
  let deviceCheckAbort;
  let speedTestAbort;
  const notify = () => { for (const listener of listeners) listener(); };
  const update = patch => { state = { ...state, ...patch }; notify(); };
  const requestJson = async (url, init) => {
    const response = await fetchImpl(url, { credentials: "same-origin", cache: "no-store", ...init });
    const body = response.status === 204 ? null : await response.json().catch(() => null);
    if (!response.ok) {
      const error = new Error(body?.error || `Server returned ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return { response, body };
  };
  const loadAccount = async () => {
    try {
      const { response, body } = await requestJson("/api/account/session");
      if (response.status === 401 || body?.authenticated === false) return { state: "guest" };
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
      return { state: "signed-in", ...stats };
    } catch (error) {
      if (error.status === 401) return { state: "guest" };
      return { state: "unavailable", error: "Account status is temporarily unavailable." };
    }
  };
  const loadCampaigns = async () => {
    try {
      const { body } = await requestJson("/api/campaigns");
      const items = Array.isArray(body?.items) ? body.items : [];
      return { state: items.length ? "ready" : "empty", items };
    } catch { return { state: "unavailable", items: [] }; }
  };
  const loadLeaderboard = async () => {
    try {
      const { body } = await requestJson("/api/leaderboard/contributions?limit=20");
      const exactUnits = value => typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value);
      if (!Number.isSafeInteger(body?.refreshedAtMs) || body.refreshedAtMs < 0 || !Array.isArray(body?.rows) ||
          !body.rows.every(row => Number.isSafeInteger(row?.rank) && row.rank > 0 && typeof row.alias === "string" &&
            exactUnits(row?.lifetime?.search) && exactUnits(row?.lifetime?.validation) && exactUnits(row?.lifetime?.total) &&
            exactUnits(row?.last30Days?.total) &&
            (row.processedRanges === undefined || exactUnits(row.processedRanges)) &&
            (row.maxProgramLength === undefined || (Number.isInteger(row.maxProgramLength) && row.maxProgramLength >= 1 && row.maxProgramLength <= 16))))
        throw new Error("Invalid leaderboard response");
      if (body.refreshedAtMs === 0 && body.rows.length === 0) return { state: "not-ready", rows: [] };
      return { state: body.rows.length ? "ready" : "empty", rows: body.rows, refreshedAt: body.refreshedAtMs };
    } catch { return { state: "error", rows: [] }; }
  };
  return {
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    getSnapshot() { return state; },
    async initialize() {
      const [account, campaigns, leaderboard] = await Promise.all([loadAccount(), loadCampaigns(), loadLeaderboard()]);
      if (cancelled) return;
      update({ account, campaigns, leaderboard });
    },
    async refreshLeaderboard() {
      update({ leaderboard: { ...state.leaderboard, state: "loading" } });
      const leaderboard = await loadLeaderboard();
      if (!cancelled) update({ leaderboard });
    },
    async signOut() {
      try {
        await requestJson("/api/account/logout", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
        update({ account: { state: "guest" } });
      } catch { update({ account: { state: "unavailable", error: "Sign out failed. Please try again." } }); }
    },
    async checkDevice() {
      if (state.device.state === "checking" || state.speedTest.state === "running") return;
      update({ device: { state: "checking", result: null, error: "" } });
      const abortController = new AbortController();
      deviceCheckAbort = abortController;
      try {
        const result = await runDeviceDetection({ WorkerImpl, onProgress: onDeviceProgress, signal: abortController.signal });
        if (!cancelled) update({ device: { state: "complete", result, error: "" },
          unsupported: !result.cpu.available && !result.gpu.available });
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
          cpuWorkerSetting: (() => {
            try { return JSON.parse(globalThis.localStorage?.getItem("p18-run-configuration-v1") ?? "null")?.cpuWorkers ?? "auto"; }
            catch { return "auto"; }
          })(),
          onProgress: progress => { if (!cancelled) update({ speedTest: {
            ...state.speedTest, state: "running", result: null, error: "", progress,
            histories: progress.histories ?? { ...state.speedTest.histories, [progress.backend]: progress.history },
          } }); },
        });
        if (!cancelled) {
          if (result.recommendedBackend) {
            try {
              const key = "p18-run-configuration-v1";
              const saved = JSON.parse(globalThis.localStorage?.getItem(key) ?? "null") ?? {};
              saved.backend = "auto";
              saved.recommendedBackend = result.recommendedBackend;
              globalThis.localStorage?.setItem(key, JSON.stringify(saved));
              const select = globalThis.document?.querySelector("#solve-backend");
              if (select) { select.value = "auto"; select.dispatchEvent(new Event("change", { bubbles: true })); }
            } catch { /* The recommendation remains visible if browser storage is unavailable. */ }
          }
          update({ speedTest: { state: "complete", result, error: "", progress: null,
            histories: { cpu: result.cpu?.history ?? [], "cpu-multicore": result.cpuMulticore?.history ?? [], webgpu: result.gpu?.history ?? [] } } });
        }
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
