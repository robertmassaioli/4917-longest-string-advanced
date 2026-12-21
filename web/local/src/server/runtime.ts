import { constants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, open, readFile, unlink, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createLocalApiServer, listenLocalApi, type LocalApiOptions } from "./http-api.ts";
import { FileObjectStore } from "../stores/file-object-store.ts";
import { ensureIncrementalAutoVacuum } from "./storage-maintenance.ts";
import { diskUsage } from "./storage-limits.ts";
import { LocalDomainService } from "./local-service.ts";
import { ReplaySupervisor, type ReplaySupervisorOptions } from "../replay/replay-supervisor.ts";
import { WasmReplayExecutor } from "../replay/wasm-replay-executor.ts";
import { AccountService, type AccountProvider } from "../../../../shared/account.ts";
import { AccountLoginService, type OAuthClientConfig } from "../../../../shared/account-login.ts";
import { SqliteAccountStore } from "../auth/account-store.ts";
import { SqliteContributionStore } from "../stores/contribution-store.ts";
import { SqliteWinnerReadStore } from "../stores/winner-read-store.ts";
import { ContributionService } from "../../../../shared/contribution.ts";
import { createLocalEmailAuth } from "../auth/email-auth.ts";
import { CandidateScreeningSupervisor } from "./candidate-screening-supervisor.ts";
import { SqliteNativeDeviceAuth } from "../auth/native-device-auth.ts";

const REQUIRED_STATIC_ASSETS = [
  "index.html", "app.js", "brand-mark.svg", "candidate-range.js", "candidate-batch-planner.js", "canonical-result.js", "local-time-resolver.js", "solve-config.js", "run-configuration.js", "run-configuration-storage.js", "run-api.js", "run-schedule.js", "upload-queue.js", "cpu-worker-pool.js",
  "assigned-unit-backend.js", "evaluator-worker.js", "wasm-completion-pool.js", "wasm-completion-worker.js", "wide-gpu-reduction.js", "assigned-cpu-progress.js",
  "solver.wgsl", "solver-search.wgsl", "solver-search-wide.wgsl", "solver-search-wide-tiled.wgsl",
];

export interface EvaluatorManifest {
  version: 2;
  campaignId: string;
  length: number;
  campaigns?: Array<{ campaignId: string; length: number }>;
  semanticsRevision: string;
  buildId: string;
  wasmModule: string;
  wasmBinary: string;
  artifacts: {
    nativeWorker: { sha256: string; bytes: number };
    wasmModule: { sha256: string; bytes: number };
    wasmBinary: { sha256: string; bytes: number };
    nodeWasmModule: { sha256: string; bytes: number };
    nodeWasmBinary: { sha256: string; bytes: number };
  };
}

export interface LocalRuntimePaths {
  projectRoot: string;
  databasePath: string;
  objectDirectory: string;
  staticDirectory: string;
  nativeWorkerPath: string;
  evaluatorManifestPath: string;
  wasmModulePath: string;
  wasmBinaryPath: string;
  nodeWasmModulePath: string;
  nodeWasmBinaryPath: string;
}

export interface LocalRuntimeOptions {
  projectRoot?: string;
  databasePath?: string;
  objectDirectory?: string;
  staticDirectory?: string;
  nativeWorkerPath?: string;
  evaluatorManifestPath?: string;
  port?: number;
  shutdownDeadlineMs?: number;
  contributionSnapshotRefreshIntervalMs?: number;
  /** How often to check for due storage tasks (Proposal 046); default one minute. */
  storageMaintenanceIntervalMs?: number;
  /** New ranges stop below this share of free disk (Proposal 046, Q5); default 0.1. */
  minFreeDiskFraction?: number;
  apiOptions?: Pick<LocalApiOptions, "maxOutstandingUnitsPerAccount" |
    "maxOutstandingCandidatesPerAccount">;
  accountOAuth?: Partial<Record<AccountProvider, OAuthClientConfig>>;
  emailAuthEnabled?: boolean;
  publicOrigin?: string;
  installSignalHandlers?: boolean;
  replaySupervisorOptions?: Partial<Omit<ReplaySupervisorOptions, "executablePath" | "executor">>;
  /** Test seam; production startup uses ReplaySupervisor directly. */
  replaySupervisorFactory?: (service: LocalDomainService, options: ReplaySupervisorOptions) => Pick<ReplaySupervisor, "start" | "stop">;
}

export interface LocalRuntime {
  address: AddressInfo;
  paths: LocalRuntimePaths;
  close(): Promise<number>;
  waitForShutdown(): Promise<number>;
  readonly shutdownExitCode: number | undefined;
}

function resolveFromRoot(projectRoot: string, value: string): string {
  return isAbsolute(value) ? resolve(value) : resolve(projectRoot, value);
}

export function parseEvaluatorManifest(value: unknown): EvaluatorManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("evaluator manifest must be an object");
  const object = value as Record<string, unknown>;
  if (object.version !== 2 || typeof object.campaignId !== "string" || object.campaignId.length === 0 ||
      !Number.isSafeInteger(object.length) || (object.length as number) < 1 || (object.length as number) > 16 ||
      typeof object.semanticsRevision !== "string" || object.semanticsRevision.length === 0 ||
      typeof object.buildId !== "string" || object.buildId.length === 0 ||
      typeof object.wasmModule !== "string" || typeof object.wasmBinary !== "string" ||
      !object.artifacts || typeof object.artifacts !== "object") {
    throw new TypeError("evaluator manifest is missing a valid identity or WASM asset path");
  }
  for (const path of [object.wasmModule, object.wasmBinary]) {
    if (path.startsWith("/") || path.split(/[\\/]/).includes("..")) throw new TypeError("manifest asset paths must be relative and stay inside static assets");
  }
  for (const key of ["nativeWorker", "wasmModule", "wasmBinary", "nodeWasmModule", "nodeWasmBinary"] as const) {
    const artifact = (object.artifacts as Record<string, unknown>)[key];
    if (!artifact || typeof artifact !== "object" || !/^[a-f0-9]{64}$/.test(String((artifact as Record<string, unknown>).sha256)) ||
        !Number.isSafeInteger((artifact as Record<string, unknown>).bytes) || ((artifact as Record<string, unknown>).bytes as number) < 1) {
      throw new TypeError(`evaluator manifest has an invalid ${key} digest`);
    }
  }
  const primaryCampaign = { campaignId: object.campaignId as string, length: object.length as number };
  let campaigns: Array<{ campaignId: string; length: number }> = [primaryCampaign];
  if (object.campaigns !== undefined) {
    if (!Array.isArray(object.campaigns) || object.campaigns.length === 0) {
      throw new TypeError("evaluator manifest campaigns must be a non-empty array");
    }
    campaigns = object.campaigns.map((candidate, index) => {
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
        throw new TypeError(`evaluator manifest campaign ${index} must be an object`);
      }
      const item = candidate as Record<string, unknown>;
      if (typeof item.campaignId !== "string" || item.campaignId.length === 0 ||
          !Number.isSafeInteger(item.length) || (item.length as number) < 1 || (item.length as number) > 16) {
        throw new TypeError(`evaluator manifest campaign ${index} has an invalid identity or length`);
      }
      return { campaignId: item.campaignId, length: item.length as number };
    });
    const campaignIds = new Set(campaigns.map(campaign => campaign.campaignId));
    if (campaignIds.size !== campaigns.length) throw new TypeError("evaluator manifest campaign IDs must be unique");
    if (!campaigns.some(campaign => campaign.campaignId === primaryCampaign.campaignId && campaign.length === primaryCampaign.length)) {
      throw new TypeError("evaluator manifest campaigns must include its primary campaign");
    }
  }
  return { ...object, campaigns } as EvaluatorManifest;
}

async function ensureReadableFile(path: string, label: string): Promise<void> {
  try { await access(path, constants.R_OK); }
  catch { throw new Error(`required ${label} is missing or unreadable: ${path}`); }
}

async function verifyArtifact(path: string, expected: { sha256: string; bytes: number }, label: string): Promise<void> {
  const metadata = await stat(path);
  if (!metadata.isFile() || metadata.size !== expected.bytes) throw new Error(`${label} size does not match evaluator manifest: ${path}`);
  const bytes = await readFile(path);
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expected.sha256) throw new Error(`${label} SHA-256 does not match evaluator manifest: ${path}`);
}

async function ensureWritableDirectory(path: string, label: string): Promise<void> {
  await mkdir(path, { recursive: true });
  const probePath = join(path, `.p18-write-check-${process.pid}-${randomUUID()}`);
  let handle;
  try {
    handle = await open(probePath, "wx", 0o600);
    await handle.writeFile(new Uint8Array([0]));
    await handle.sync();
  } catch (error) {
    throw new Error(`${label} is not writable: ${path}`, { cause: error });
  } finally {
    if (handle) await handle.close().catch(() => undefined);
    await unlink(probePath).catch(() => undefined);
  }
}

async function preflight(paths: LocalRuntimePaths): Promise<EvaluatorManifest> {
  await ensureReadableFile(paths.evaluatorManifestPath, "evaluator/build manifest");
  let manifest: EvaluatorManifest;
  try { manifest = parseEvaluatorManifest(JSON.parse(await readFile(paths.evaluatorManifestPath, "utf8")) as unknown); }
  catch (error) { throw new Error(`invalid evaluator/build manifest: ${String(error)}`, { cause: error }); }
  for (const asset of REQUIRED_STATIC_ASSETS) await ensureReadableFile(join(paths.staticDirectory, asset), `static asset ${asset}`);
  const manifestWasmModule = resolve(paths.staticDirectory, manifest.wasmModule);
  const manifestWasmBinary = resolve(paths.staticDirectory, manifest.wasmBinary);
  if (manifestWasmModule !== paths.wasmModulePath || manifestWasmBinary !== paths.wasmBinaryPath) {
    throw new Error("manifest WASM paths do not match resolved runtime WASM paths");
  }
  await ensureReadableFile(paths.wasmModulePath, "WASM module");
  await ensureReadableFile(paths.wasmBinaryPath, "WASM binary");
  await ensureReadableFile(paths.nodeWasmModulePath, "Node WASM module");
  await ensureReadableFile(paths.nodeWasmBinaryPath, "Node WASM binary");
  await verifyArtifact(paths.wasmModulePath, manifest.artifacts.wasmModule, "WASM module");
  await verifyArtifact(paths.wasmBinaryPath, manifest.artifacts.wasmBinary, "WASM binary");
  await verifyArtifact(paths.nodeWasmModulePath, manifest.artifacts.nodeWasmModule, "Node WASM module");
  await verifyArtifact(paths.nodeWasmBinaryPath, manifest.artifacts.nodeWasmBinary, "Node WASM binary");
  try { await access(paths.nativeWorkerPath, constants.R_OK | constants.X_OK); }
  catch { throw new Error(`required executable native replay worker is missing or not executable: ${paths.nativeWorkerPath}`); }
  await verifyArtifact(paths.nativeWorkerPath, manifest.artifacts.nativeWorker, "native replay worker");
  await ensureWritableDirectory(dirname(paths.databasePath), "database directory");
  try {
    await access(paths.databasePath, constants.W_OK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`database is not writable: ${paths.databasePath}`, { cause: error });
  }
  await ensureWritableDirectory(paths.objectDirectory, "object store directory");
  return manifest;
}

export function resolveLocalRuntimePaths(options: LocalRuntimeOptions = {}): LocalRuntimePaths {
  const projectRoot = resolve(options.projectRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../../.."));
  const databasePath = resolveFromRoot(projectRoot, options.databasePath ?? "web/local/data/campaign.sqlite");
  const staticDirectory = resolveFromRoot(projectRoot, options.staticDirectory ?? "web/browser/dist");
  return {
    projectRoot,
    databasePath,
    objectDirectory: resolveFromRoot(projectRoot, options.objectDirectory ?? `${databasePath}.objects`),
    staticDirectory,
    nativeWorkerPath: resolveFromRoot(projectRoot, options.nativeWorkerPath ?? "build/native-proposal18/4917-replay-worker"),
    evaluatorManifestPath: resolveFromRoot(projectRoot, options.evaluatorManifestPath ?? "build/native-proposal18/evaluator-manifest.json"),
    wasmModulePath: join(staticDirectory, "wasm", "machine.js"),
    wasmBinaryPath: join(staticDirectory, "wasm", "machine.wasm"),
    nodeWasmModulePath: join(projectRoot, "web", "local", "wasm", "machine.js"),
    nodeWasmBinaryPath: join(projectRoot, "web", "local", "wasm", "machine.wasm"),
  };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolveClose, reject) => {
    if (!server.listening) { resolveClose(); return; }
    server.close(error => error ? reject(error) : resolveClose());
    server.closeIdleConnections();
  });
}

export async function startLocalRuntime(options: LocalRuntimeOptions = {}): Promise<LocalRuntime> {
  const paths = resolveLocalRuntimePaths(options);
  const port = options.port ?? 8000;
  const shutdownDeadlineMs = options.shutdownDeadlineMs ?? 5_000;
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new RangeError("port must be an integer from 0 through 65535");
  if (!Number.isSafeInteger(shutdownDeadlineMs) || shutdownDeadlineMs <= 0) throw new RangeError("shutdownDeadlineMs must be positive");
  const manifest = await preflight(paths);
  // Incremental auto-vacuum can only be switched on by a full VACUUM, so do it before any store opens the file.
  if (ensureIncrementalAutoVacuum(paths.databasePath) === "converted") console.info("Switched the database to incremental auto-vacuum");
  const minFreeDiskFraction = options.minFreeDiskFraction ?? 0.1;
  if (!(minFreeDiskFraction >= 0 && minFreeDiskFraction < 1)) throw new RangeError("minFreeDiskFraction must be from 0 up to 1");
  const service = new LocalDomainService(paths.databasePath, { objectStore: new FileObjectStore(paths.objectDirectory),
    preparedCandidateRangesOnly: true, diskProbe: () => diskUsage(paths.databasePath), minFreeDiskFraction });
  const accountStore = new SqliteAccountStore(paths.databasePath);
  const contributionStore = new SqliteContributionStore(paths.databasePath);
  const winnerReadStore = new SqliteWinnerReadStore(paths.databasePath);
  const nativeDeviceAuth = new SqliteNativeDeviceAuth(paths.databasePath);
  const contributions = new ContributionService(contributionStore);
  const accounts = new AccountService(accountStore);
  const accountLogins = new Map<string, AccountLoginService>();
  const loginForOrigin = (origin: string): AccountLoginService => {
    let login = accountLogins.get(origin);
    if (!login) {
      login = new AccountLoginService({ store: accountStore, accounts, config: { publicOrigin: origin, ...options.accountOAuth },
        openidClient: () => import("openid-client") });
      accountLogins.set(origin, login);
    }
    return login;
  };
  let server: Server | undefined;
  let emailAuth: Awaited<ReturnType<typeof createLocalEmailAuth>> | undefined;
  let contributionRefreshTimer: ReturnType<typeof setInterval> | undefined;
  let storageMaintenanceTimer: ReturnType<typeof setInterval> | undefined;
  let contributionRefreshInFlight: Promise<void> | undefined;
  let replay: Pick<ReplaySupervisor, "start" | "stop"> | undefined;
  let candidateScreening: Pick<CandidateScreeningSupervisor, "start" | "stop"> | undefined;
  let signalHandlers: Array<[NodeJS.Signals, () => void]> = [];
  let shutdownExitCode: number | undefined;
  let shutdownPromise: Promise<number> | undefined;
  let resolveStopped: (code: number) => void = () => undefined;
  const stopped = new Promise<number>(resolveStoppedValue => { resolveStopped = resolveStoppedValue; });
  let address: AddressInfo;
  let startupInterrupted = false;
  const onStartupSignal = () => { startupInterrupted = true; server?.closeAllConnections(); };
  const startupSignalHandlers: Array<[NodeJS.Signals, () => void]> = options.installSignalHandlers
    ? [["SIGINT", onStartupSignal], ["SIGTERM", onStartupSignal]] : [];
  try {
    if (options.emailAuthEnabled ?? process.env.P18_EMAIL_AUTH_ENABLED === "true") {
      const devMagicLinksEnabled = process.env.P18_PROFILE === "local" &&
        process.env.P18_DEV_MAGIC_LINKS_ENABLED !== "false" && !process.env.AWS_LAMBDA_FUNCTION_NAME &&
        !process.env.AWS_EXECUTION_ENV && process.env.NODE_ENV !== "production";
      emailAuth = await createLocalEmailAuth({ databasePath: paths.databasePath, accounts, devMagicLinksEnabled });
    }
    const provisionedCampaigns = (manifest.campaigns ?? [{ campaignId: manifest.campaignId, length: manifest.length }]).map(campaign =>
      service.ensureCampaign({ ...campaign,
        evaluator: { semanticsRevision: manifest.semanticsRevision, buildId: manifest.buildId } }));
    server = createLocalApiServer(service, { accountAuth: { accounts, loginForOrigin }, emailAuth, nativeDeviceAuth, contributions, winnerReads: winnerReadStore, profiles: contributionStore, campaigns: provisionedCampaigns,
      publicOrigin: options.publicOrigin,
      staticDirectory: paths.staticDirectory,
      maxOutstandingUnitsPerAccount: 10,
      maxOutstandingCandidatesPerAccount: "687194767360",
      ...options.apiOptions });
    for (const [signal, handler] of startupSignalHandlers) process.once(signal, handler);
    address = await listenLocalApi(server, port);
    for (const [signal, handler] of startupSignalHandlers) process.off(signal, handler);
    if (startupInterrupted) throw new Error("startup interrupted by shutdown signal");
    const replayOptions = { executablePath: paths.nativeWorkerPath,
      ...options.replaySupervisorOptions,
      executor: new WasmReplayExecutor({ modulePath: paths.nodeWasmModulePath, binaryPath: paths.nodeWasmBinaryPath,
        buildId: manifest.buildId, semanticsRevision: manifest.semanticsRevision,
        instructionBudget: options.replaySupervisorOptions?.instructionBudget }) };
    replay = options.replaySupervisorFactory
      ? options.replaySupervisorFactory(service, replayOptions)
      : new ReplaySupervisor(service, replayOptions);
    candidateScreening = new CandidateScreeningSupervisor(service, {
      modulePath: paths.nodeWasmModulePath, binaryPath: paths.nodeWasmBinaryPath,
      onError: error => console.error("Candidate range screening failed; the full range was returned to the ready queue", error),
    });
    candidateScreening.start();
    const refreshContributions = (): Promise<void> => {
      if (contributionRefreshInFlight) return contributionRefreshInFlight;
      contributionRefreshInFlight = contributions.refreshSnapshot({ nowMs: Date.now() }).then(() => undefined)
        .catch(error => { console.error("Contribution snapshot refresh failed", error); })
        .finally(() => { contributionRefreshInFlight = undefined; });
      return contributionRefreshInFlight;
    };
    void refreshContributions();
    const refreshIntervalMs = options.contributionSnapshotRefreshIntervalMs ?? 60_000;
    if (!Number.isSafeInteger(refreshIntervalMs) || refreshIntervalMs <= 0) throw new RangeError("contributionSnapshotRefreshIntervalMs must be positive");
    contributionRefreshTimer = setInterval(() => { void refreshContributions(); }, refreshIntervalMs);
    contributionRefreshTimer.unref();
    const storageIntervalMs = options.storageMaintenanceIntervalMs ?? 60_000;
    if (!Number.isSafeInteger(storageIntervalMs) || storageIntervalMs <= 0) throw new RangeError("storageMaintenanceIntervalMs must be positive");
    const runStorageMaintenance = () => {
      try {
        for (const run of service.runStorageMaintenance()) if (run.error) console.error(`Storage task ${run.task} failed: ${run.error}`);
      } catch (error) { console.error("Storage maintenance failed", error); }
    };
    storageMaintenanceTimer = setInterval(runStorageMaintenance, storageIntervalMs);
    storageMaintenanceTimer.unref();
    const close = (): Promise<number> => {
      if (shutdownPromise) return shutdownPromise;
      shutdownPromise = (async () => {
        let failed = false;
        if (contributionRefreshTimer !== undefined) clearInterval(contributionRefreshTimer);
        contributionRefreshTimer = undefined;
        if (storageMaintenanceTimer !== undefined) clearInterval(storageMaintenanceTimer);
        storageMaintenanceTimer = undefined;
        const serverClose = closeServer(server!);
        const replayStop = replay!.stop();
        const candidateScreeningStop = candidateScreening!.stop();
        const contributionRefreshStop = contributionRefreshInFlight ?? Promise.resolve();
        let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
        const results = await Promise.race([
          Promise.allSettled([serverClose, replayStop, candidateScreeningStop, contributionRefreshStop]).then(result => ({ timedOut: false as const, result })),
          new Promise<{ timedOut: true; result?: never }>(resolveTimeout => {
            deadlineTimer = setTimeout(() => {
              failed = true;
              server?.closeAllConnections();
              resolveTimeout({ timedOut: true });
            }, shutdownDeadlineMs);
          }),
        ]);
        if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
        if (results.timedOut) {
          failed = true;
          server?.closeAllConnections();
        } else if (results.result.some(result => result.status === "rejected")) failed = true;
        await contributionRefreshStop.catch(() => { failed = true; });
        try { service.close(); } catch { failed = true; }
        try { accountStore.close(); } catch { failed = true; }
        try { contributionStore.close(); } catch { failed = true; }
        try { winnerReadStore.close(); } catch { failed = true; }
        try { nativeDeviceAuth.close(); } catch { failed = true; }
        try { emailAuth?.close(); } catch { failed = true; }
        shutdownExitCode = failed ? 1 : 0;
        for (const [signal, handler] of signalHandlers) process.off(signal, handler);
        signalHandlers = [];
        resolveStopped(shutdownExitCode);
        return shutdownExitCode;
      })();
      return shutdownPromise;
    };
    if (options.installSignalHandlers) {
      const onSignal = () => { void close(); };
      signalHandlers = [["SIGINT", onSignal], ["SIGTERM", onSignal]];
      for (const [signal, handler] of signalHandlers) process.once(signal, handler);
    }
    replay.start();
    return {
      address,
      paths,
      close,
      waitForShutdown: () => stopped,
      get shutdownExitCode() { return shutdownExitCode; },
    };
  } catch (error) {
    if (contributionRefreshTimer !== undefined) clearInterval(contributionRefreshTimer);
    contributionRefreshTimer = undefined;
    for (const [signal, handler] of startupSignalHandlers) process.off(signal, handler);
    for (const [signal, handler] of signalHandlers) process.off(signal, handler);
    if (server?.listening) await closeServer(server).catch(() => undefined);
    try { await replay?.stop(); } catch { /* preserve startup error */ }
    try { await contributionRefreshInFlight; } catch { /* preserve startup error */ }
    try { service.close(); } catch { /* preserve startup error */ }
    try { accountStore.close(); } catch { /* preserve startup error */ }
    try { contributionStore.close(); } catch { /* preserve startup error */ }
    try { winnerReadStore.close(); } catch { /* preserve startup error */ }
    try { nativeDeviceAuth.close(); } catch { /* preserve startup error */ }
    try { emailAuth?.close(); } catch { /* preserve startup error */ }
    throw error;
  }
}

export function localRuntimeOptionsFromEnvironment(projectRoot?: string): LocalRuntimeOptions {
  const resolvedRoot = resolve(projectRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../../.."));
  const google = process.env.GOOGLE_CLIENT_ID?.trim() && process.env.GOOGLE_CLIENT_SECRET?.trim()
    ? { clientId: process.env.GOOGLE_CLIENT_ID.trim(), clientSecret: process.env.GOOGLE_CLIENT_SECRET.trim() } : undefined;
  const github = process.env.GITHUB_CLIENT_ID?.trim() && process.env.GITHUB_CLIENT_SECRET?.trim()
    ? { clientId: process.env.GITHUB_CLIENT_ID.trim(), clientSecret: process.env.GITHUB_CLIENT_SECRET.trim() } : undefined;
  const emailAuthEnabled = process.env.P18_EMAIL_AUTH_ENABLED ?? "false";
  if (emailAuthEnabled !== "true" && emailAuthEnabled !== "false") throw new Error("P18_EMAIL_AUTH_ENABLED must be true or false");
  return {
    projectRoot: resolvedRoot,
    ...(process.env.P18_DATABASE_PATH ? { databasePath: process.env.P18_DATABASE_PATH } : {}),
    ...(process.env.P18_OBJECT_DIRECTORY ? { objectDirectory: process.env.P18_OBJECT_DIRECTORY } : {}),
    ...(process.env.P18_STATIC_DIRECTORY ? { staticDirectory: process.env.P18_STATIC_DIRECTORY } : {}),
    ...(process.env.P18_REPLAY_EXECUTABLE ? { nativeWorkerPath: process.env.P18_REPLAY_EXECUTABLE } : {}),
    ...(process.env.P18_EVALUATOR_MANIFEST ? { evaluatorManifestPath: process.env.P18_EVALUATOR_MANIFEST } : {}),
    port: Number(process.env.P18_PORT ?? "8000"),
    emailAuthEnabled: emailAuthEnabled === "true",
    ...(process.env.P18_PUBLIC_ORIGIN ? { publicOrigin: process.env.P18_PUBLIC_ORIGIN } : {}),
    shutdownDeadlineMs: Number(process.env.P18_SHUTDOWN_DEADLINE_MS ?? "5000"),
    ...(process.env.P18_MIN_FREE_DISK_FRACTION ? { minFreeDiskFraction: Number(process.env.P18_MIN_FREE_DISK_FRACTION) } : {}),
    apiOptions: {
      ...(process.env.P18_MAX_OUTSTANDING_UNITS ? { maxOutstandingUnitsPerAccount: Number(process.env.P18_MAX_OUTSTANDING_UNITS) } : {}),
      ...(process.env.P18_MAX_OUTSTANDING_CANDIDATES ? { maxOutstandingCandidatesPerAccount: process.env.P18_MAX_OUTSTANDING_CANDIDATES } : {}),
    },
    installSignalHandlers: true,
    ...(google || github ? { accountOAuth: { ...(google ? { google } : {}), ...(github ? { github } : {}) } } : {}),
  };
}
