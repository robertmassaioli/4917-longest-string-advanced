import assert from "node:assert/strict";
import { chmod, copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { parseEvaluatorManifest, startLocalRuntime } from "../../src/server/runtime.ts";
import { writeEvaluatorManifest } from "../../src/artifacts/write-evaluator-manifest.ts";
import { connect, createServer } from "node:net";
import { LocalDomainService } from "../../src/server/local-service.ts";
import { SqliteContributionStore } from "../../src/stores/contribution-store.ts";
import { CANDIDATE_RANGE_SIZE, effectiveProgramLength } from "../../../../shared/domain.ts";
import Protobuf from "../../../../shared/generated/proto/longest_string/v1/transport_pb.js";
import RunsProtobuf from "../../../../shared/generated/proto/longest_string/v1/runs_pb.js";
import { WasmReplayExecutor } from "../../src/replay/wasm-replay-executor.ts";
import { ReplaySupervisor } from "../../src/replay/replay-supervisor.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const NATIVE = join(ROOT, "build/native-proposal18/4917-replay-worker");

async function fixture(context: { after(callback: () => void): void }, campaigns?: Array<{ campaignId: string; length: number }>) {
  const directory = await mkdtemp(join(tmpdir(), "p18-runtime-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const manifestPath = join(directory, "evaluator-manifest.json");
  await writeEvaluatorManifest({ staticDirectory: join(ROOT, "web/browser"), nativeWorkerPath: NATIVE, outputPath: manifestPath,
    ...(campaigns?.length ? { campaignId: campaigns[0]!.campaignId, length: campaigns[0]!.length, campaigns } : {}) });
  return { directory, manifestPath };
}

async function contributionRuntimeFixture(context: { after(callback: () => void): void }) {
  const directory = await mkdtemp(join(tmpdir(), "p18-contribution-runtime-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const staticDirectory = join(directory, "static");
  const wasmDirectory = join(staticDirectory, "wasm");
  await mkdir(wasmDirectory, { recursive: true });
  for (const asset of ["index.html", "app.js", "brand-mark.svg", "candidate-range.js", "candidate-batch-planner.js", "canonical-result.js", "local-time-resolver.js", "solve-config.js", "run-configuration.js", "run-configuration-storage.js", "run-api.js", "run-schedule.js",
    "upload-queue.js", "assigned-unit-backend.js", "assigned-cpu-progress.js", "cpu-worker-pool.js", "evaluator-worker.js", "wasm-completion-pool.js",
    "wasm-completion-worker.js", "wide-gpu-reduction.js", "solver.wgsl", "solver-search.wgsl", "solver-search-wide.wgsl", "solver-search-wide-tiled.wgsl"]) {
    const sourceRoot = ["index.html", "app.js"].includes(asset)
      ? join(ROOT, "web/browser/dist") : join(ROOT, "web/browser");
    const sourcePath = asset === "brand-mark.svg"
      ? join(ROOT, "web/browser/app/public", asset)
      : join(sourceRoot, asset);
    await copyFile(sourcePath, join(staticDirectory, asset));
  }
  const buildAssetsDirectory = join(staticDirectory, "assets");
  await mkdir(buildAssetsDirectory, { recursive: true });
  for (const asset of await readdir(join(ROOT, "web/browser/dist/assets"))) {
    await copyFile(join(ROOT, "web/browser/dist/assets", asset), join(buildAssetsDirectory, asset));
  }
  await writeFile(join(wasmDirectory, "machine.js"), "fixture wasm glue");
  await writeFile(join(wasmDirectory, "machine.wasm"), Buffer.from([0, 97, 115, 109]));
  const nativeWorkerPath = join(directory, "fixture-worker");
  await writeFile(nativeWorkerPath, "#!/bin/sh\nexit 0\n");
  await chmod(nativeWorkerPath, 0o755);
  const manifestPath = join(directory, "evaluator-manifest.json");
  await writeEvaluatorManifest({ staticDirectory, nativeWorkerPath, outputPath: manifestPath });
  return { directory, staticDirectory, nativeWorkerPath, manifestPath };
}

function bareManifest(extra: Record<string, unknown> = {}) {
  return {
    version: 2,
    campaignId: "custom-length-4",
    length: 4,
    semanticsRevision: "canonical-4917-v1",
    buildId: "custom-build",
    wasmModule: "wasm/machine.js",
    wasmBinary: "wasm/machine.wasm",
    artifacts: Object.fromEntries(["nativeWorker", "wasmModule", "wasmBinary", "nodeWasmModule", "nodeWasmBinary"].map(key =>
      [key, { sha256: "a".repeat(64), bytes: 1 }])),
    ...extra,
  };
}

test("manifest parsing keeps legacy single-campaign manifests and validates explicit campaigns", () => {
  const legacy = parseEvaluatorManifest(bareManifest());
  assert.deepEqual(legacy.campaigns, [{ campaignId: "custom-length-4", length: 4 }]);

  const campaigns = Array.from({ length: 6 }, (_, index) => ({ campaignId: `demo-length-${index + 1}`, length: index + 1 }));
  const multi = parseEvaluatorManifest(bareManifest({ campaignId: "demo-length-2", length: 2, campaigns }));
  assert.deepEqual(multi.campaigns, campaigns);
  assert.throws(() => parseEvaluatorManifest(bareManifest({ campaigns: [...campaigns, campaigns[0]] })), /IDs must be unique/);
  assert.throws(() => parseEvaluatorManifest(bareManifest({ campaigns: campaigns.slice(1) })), /include its primary campaign/);
  assert.throws(() => parseEvaluatorManifest(bareManifest({ campaigns: [{ campaignId: "fake", length: 17 }] })), /invalid identity or length/);
});

test("runtime provisions and advertises exactly the campaigns in its manifest", async context => {
  const campaigns = [{ campaignId: "longest-program-search-v1", length: 16 }];
  const f = await fixture(context, campaigns);
  const databasePath = join(f.directory, "multi-campaign.sqlite");
  const priorDatabase = new LocalDomainService(databasePath);
  priorDatabase.createCampaign({ campaignId: "stale-unclaimed-length-7", length: 7,
    evaluator: { semanticsRevision: "old-revision", buildId: "old-build" } });
  priorDatabase.close();
  const runtime = await startLocalRuntime({
    projectRoot: ROOT,
    databasePath,
    objectDirectory: join(f.directory, "objects"),
    evaluatorManifestPath: f.manifestPath,
    nativeWorkerPath: NATIVE,
    port: 0,
    replaySupervisorFactory: () => ({ start() {}, stop: async () => {} }),
  });
  context.after(async () => { await runtime.close(); });
  const origin = `http://127.0.0.1:${runtime.address.port}`;
  const page = await fetch(`${origin}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /4917 · Search volunteers/);
  for (const asset of ["app.js", "brand-mark.svg", "cpu-worker-pool.js"]) {
    const response = await fetch(`${origin}/${asset}`);
    assert.equal(response.status, 200, `${asset} is part of the published client bundle`);
  }
  const emittedBuildAssets = await readdir(join(ROOT, "web/browser/dist/assets"));
  assert.ok(emittedBuildAssets.length > 0, "the browser build emits worker and WASM assets");
  for (const asset of emittedBuildAssets) {
    const response = await fetch(`${origin}/assets/${asset}`);
    assert.equal(response.status, 200, `${asset} is part of the published React build`);
    assert.ok(Number(response.headers.get("content-length")) > 0);
  }
  assert.equal((await fetch(`${origin}/assets/unexpected.js`)).status, 404, "unrecognized build assets are not served");
  assert.equal((await fetch(`${origin}/ui.js`)).status, 404, "the legacy run UI is not served by the React application");
  const response = await fetch(`${origin}/api/v1/campaigns`, { headers: { Accept: "application/protobuf" } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/protobuf");
  const body = Protobuf.CampaignListResponse.deserializeBinary(new Uint8Array(await response.arrayBuffer())).toObject();
  assert.deepEqual(body.itemsList.map(({ campaignId, length }) => ({ campaignId, length })), campaigns);
  assert.ok(body.itemsList.every(item => item.evaluator?.semanticsRevision === "canonical-4917-v1" && item.evaluator?.buildId === "browser-wasm-length16-v1"));
  const unsupportedRun = await fetch(`${origin}/api/v1/runs`, {
    method: "POST", headers: { Origin: origin, Accept: "application/protobuf", "Content-Type": "application/protobuf" },
  });
  assert.equal(unsupportedRun.status, 401);
  assert.equal(unsupportedRun.headers.get("content-type"), "application/protobuf");
});

test("runtime background screening prepares candidate inventory without a lease request", async context => {
  const f = await fixture(context, [{ campaignId: "longest-program-search-v1", length: 16 }]);
  const databasePath = join(f.directory, "screening.sqlite");
  const runtime = await startLocalRuntime({ projectRoot: ROOT, databasePath, objectDirectory: join(f.directory, "objects"),
    evaluatorManifestPath: f.manifestPath, nativeWorkerPath: NATIVE, port: 0,
    replaySupervisorFactory: () => ({ start() {}, stop: async () => {} }) });
  context.after(async () => { await runtime.close(); });
  const observer = new LocalDomainService(databasePath);
  context.after(() => observer.close());
  const deadline = Date.now() + 5_000;
  let inventory = observer.readyRangeInventory("longest-program-search-v1");
  while (inventory.screening.attempts === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50));
    inventory = observer.readyRangeInventory("longest-program-search-v1");
  }
  assert.ok(inventory.screening.attempts > 0, "the Node WASM screening worker completed a representative");
  assert.ok(BigInt(inventory.generalizedRanges) > 0n || BigInt(inventory.readyRanges) > 0n,
    "screening either recorded generalized coverage or made a full ready range");
});

test("runtime starts contribution snapshot refresh immediately and awaits it before closing SQLite", async context => {
  const f = await contributionRuntimeFixture(context);
  let releaseRefresh!: () => void;
  let markRefreshStarted!: () => void;
  const refreshStarted = new Promise<void>(resolveStarted => { markRefreshStarted = resolveStarted; });
  let refreshCalls = 0;
  let contributionStoreClosed = false;
  const originalRefresh = SqliteContributionStore.prototype.refreshSnapshot;
  const originalClose = SqliteContributionStore.prototype.close;
  SqliteContributionStore.prototype.refreshSnapshot = function () {
    refreshCalls++;
    markRefreshStarted();
    return new Promise(resolveRefresh => { releaseRefresh = () => resolveRefresh({ refreshedAtMs: 1, rows: [] }); });
  };
  SqliteContributionStore.prototype.close = function () {
    contributionStoreClosed = true;
    originalClose.call(this);
  };
  let runtime: Awaited<ReturnType<typeof startLocalRuntime>> | undefined;
  try {
    runtime = await startLocalRuntime({
      databasePath: join(f.directory, "contributions.sqlite"),
      objectDirectory: join(f.directory, "objects"),
      staticDirectory: f.staticDirectory,
      evaluatorManifestPath: f.manifestPath,
      nativeWorkerPath: f.nativeWorkerPath,
      port: 0,
      replaySupervisorFactory: () => ({ start() {}, stop: async () => {} }),
    });
    await refreshStarted;
    assert.equal(refreshCalls, 1, "startup starts one immediate refresh");
    const closing = runtime.close();
    await new Promise<void>(resolveTurn => setImmediate(resolveTurn));
    assert.equal(contributionStoreClosed, false, "SQLite stays open while refresh is active");
    releaseRefresh();
    assert.equal(await closing, 0);
    assert.equal(contributionStoreClosed, true, "contribution store closes after refresh finishes");
  } finally {
    releaseRefresh?.();
    if (runtime) await runtime.close();
    SqliteContributionStore.prototype.refreshSnapshot = originalRefresh;
    SqliteContributionStore.prototype.close = originalClose;
  }
});

test("runtime preflight refuses missing build artifacts without invoking a build", async context => {
  const f = await fixture(context);
  const absentRoot = join(f.directory, "no-build-happened");
  await assert.rejects(startLocalRuntime({
    projectRoot: ROOT,
    databasePath: join(f.directory, "db.sqlite"),
    objectDirectory: join(f.directory, "objects"),
    evaluatorManifestPath: f.manifestPath,
    nativeWorkerPath: join(absentRoot, "worker"),
    port: 0,
  }), /native replay worker is missing/);
  await assert.rejects(import("node:fs/promises").then(fs => fs.access(absentRoot)));

  await assert.rejects(startLocalRuntime({
    projectRoot: ROOT,
    databasePath: join(f.directory, "db2.sqlite"),
    objectDirectory: join(f.directory, "objects2"),
    evaluatorManifestPath: join(f.directory, "missing-manifest.json"),
    nativeWorkerPath: NATIVE,
    port: 0,
  }), /evaluator\/build manifest is missing/);

  const tamperedWorker = join(f.directory, "tampered-worker");
  await copyFile(NATIVE, tamperedWorker);
  await chmod(tamperedWorker, 0o755);
  await writeFile(tamperedWorker, "tampered executable bytes");
  await assert.rejects(startLocalRuntime({
    projectRoot: ROOT,
    databasePath: join(f.directory, "db3.sqlite"),
    objectDirectory: join(f.directory, "objects3"),
    evaluatorManifestPath: f.manifestPath,
    nativeWorkerPath: tamperedWorker,
    port: 0,
  }), /native replay worker size does not match/);
});

test("runtime rejects unwritable persistence before becoming ready", async context => {
  const f = await fixture(context);
  const blocker = join(f.directory, "not-a-directory");
  await writeFile(blocker, "file");
  await assert.rejects(startLocalRuntime({
    projectRoot: ROOT,
    databasePath: join(blocker, "campaign.sqlite"),
    objectDirectory: join(f.directory, "objects"),
    evaluatorManifestPath: f.manifestPath,
    nativeWorkerPath: NATIVE,
    port: 0,
  }), /database directory is not writable|EEXIST/);
});

test("occupied loopback port never starts the replay supervisor", async context => {
  const f = await fixture(context);
  const occupied = createServer();
  await new Promise<void>((resolveListen, reject) => {
    occupied.once("error", reject);
    occupied.listen(0, "127.0.0.1", resolveListen);
  });
  context.after(() => new Promise<void>(resolveClose => occupied.close(() => resolveClose())));
  const port = (occupied.address() as { port: number }).port;
  let starts = 0;
  let stops = 0;
  await assert.rejects(startLocalRuntime({
    projectRoot: ROOT,
    databasePath: join(f.directory, "db.sqlite"),
    objectDirectory: join(f.directory, "objects"),
    evaluatorManifestPath: f.manifestPath,
    nativeWorkerPath: NATIVE,
    port,
    replaySupervisorFactory: () => ({ start: () => { starts++; }, stop: async () => { stops++; } }),
  }), /EADDRINUSE/);
  assert.equal(starts, 0);
  assert.equal(stops, 0);
});

function readyLine(output: string): number | undefined {
  const match = output.match(/Proposal 18 local demo listening at http:\/\/127\.0\.0\.1:(\d+)/);
  return match ? Number(match[1]) : undefined;
}

async function launchRuntime(env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, ["--experimental-strip-types", join(ROOT, "web/local/src/server/start.ts")], {
    cwd: ROOT,
    env: { ...process.env, ...env, P18_PORT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", data => { output += data; });
  child.stderr.setEncoding("utf8").on("data", data => { output += data; });
  const deadline = Date.now() + 10_000;
  while (readyLine(output) === undefined && Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`runtime exited before readiness: ${output}`);
    await new Promise(resolveWait => setTimeout(resolveWait, 20));
  }
  const port = readyLine(output);
  if (port === undefined) { child.kill("SIGKILL"); throw new Error(`runtime did not become ready: ${output}`); }
  return { child, port, get output() { return output; } };
}

async function stopTwice(child: ReturnType<typeof spawn>): Promise<number> {
  child.kill("SIGTERM");
  child.kill("SIGTERM");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exit = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  const [code, signal] = await Promise.race([
    exit,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("runtime shutdown exceeded 5 seconds")), 5_000); }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
  assert.equal(signal, null);
  return code ?? -1;
}

test("repeated SIGTERM shuts down cleanly and unauthenticated work remains unavailable after restart", async context => {
  const f = await fixture(context);
  const db = join(f.directory, "persistent.sqlite");
  const env = {
    P18_DATABASE_PATH: db,
    P18_OBJECT_DIRECTORY: `${db}.objects`,
    P18_EVALUATOR_MANIFEST: f.manifestPath,
    P18_REPLAY_EXECUTABLE: NATIVE,
  };
  const first = await launchRuntime(env);
  assert.equal(await stopTwice(first.child), 0);

  const second = await launchRuntime(env);
  const create = await fetch(`http://127.0.0.1:${second.port}/api/v1/runs`, {
    method: "POST",
    headers: { Origin: `http://127.0.0.1:${second.port}`, Accept: "application/protobuf", "Content-Type": "application/protobuf" },
  });
  assert.equal(create.status, 401);
  assert.equal(create.headers.get("content-type"), "application/protobuf");
  assert.equal(await stopTwice(second.child), 0);
});

test("shutdown deadline bounds an active incomplete HTTP request", async context => {
  const f = await fixture(context);
  const db = join(f.directory, "active-request.sqlite");
  const runtime = await launchRuntime({
    P18_DATABASE_PATH: db,
    P18_OBJECT_DIRECTORY: `${db}.objects`,
    P18_EVALUATOR_MANIFEST: f.manifestPath,
    P18_REPLAY_EXECUTABLE: NATIVE,
    P18_SHUTDOWN_DEADLINE_MS: "250",
  });
  const socket = connect(runtime.port, "127.0.0.1");
  socket.on("error", () => {}); // The shutdown deadline closes active sockets, which may surface as ECONNRESET.
  context.after(() => socket.destroy());
  await once(socket, "connect");
  socket.write(`POST /api/v1/dev/magic-link HTTP/1.1\r\nHost: 127.0.0.1:${runtime.port}\r\nOrigin: http://127.0.0.1:${runtime.port}\r\nAccept: application/protobuf\r\nContent-Type: application/protobuf\r\nContent-Length: 20\r\n\r\n{`);
  await new Promise(resolveWait => setTimeout(resolveWait, 50));
  const started = Date.now();
  runtime.child.kill("SIGTERM");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exit = once(runtime.child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  const [code] = await Promise.race([
    exit,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("active request prevented bounded shutdown")), 3_000); }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
  assert.equal(code, 1);
  assert.ok(Date.now() - started < 2_500);
});

test("runtime shutdown waits for active Node WASM replay before closing durable state", async context => {
  const f = await fixture(context);
  const db = join(f.directory, "active-wasm-replay.sqlite");
  const service = new LocalDomainService(db);
  service.createCampaign({ campaignId: "longest-program-search-v1", length: 16,
    evaluator: { semanticsRevision: "canonical-4917-v1", buildId: "browser-wasm-length16-v1" } });
  const assignmentOutcome = service.leaseOutcome({ accountId: "runtime-replay-account", campaignId: "longest-program-search-v1",
    requestId: "winner-first-range", requestedCandidates: CANDIDATE_RANGE_SIZE.toString(), leaseDurationMs: 120_000 });
  const assignment = assignmentOutcome.status === "leased" ? assignmentOutcome.assignment : undefined;
  assert.ok(assignment);
  const candidateId = assignment.interval.startId;
  const result = {
    protocolVersion: 3, kind: "unit-result", jobId: assignment.jobId, campaignId: assignment.campaignId,
    leaseGeneration: assignment.lease.generation,
    evaluator: assignment.evaluator, outcomes: { halted: CANDIDATE_RANGE_SIZE.toString(), cycled: "0", pruned: "0", errors: "0" },
    winnersByLength: { [effectiveProgramLength(BigInt(candidateId), assignment.length)]: {
      bestScore: "0", winners: [{ id: candidateId }],
    } },
  };
  service.submit({ submissionId: "runtime-wasm-replay-submission", assignment, result });
  service.close();

  let markReplayStarted!: () => void;
  let releaseReplay!: () => void;
  const replayStarted = new Promise<void>(resolveStarted => { markReplayStarted = resolveStarted; });
  const replayGate = new Promise<void>(resolveReplay => { releaseReplay = resolveReplay; });
  const runtime = await startLocalRuntime({
    projectRoot: ROOT,
    databasePath: db,
    objectDirectory: `${db}.objects`,
    evaluatorManifestPath: f.manifestPath,
    nativeWorkerPath: NATIVE,
    port: 0,
    shutdownDeadlineMs: 3_000,
    replaySupervisorFactory: (localService, options) => {
      const configured = options.executor!;
      const blockingExecutor = {
        buildId: configured.buildId,
        semanticsRevision: configured.semanticsRevision,
        async runSlice() {
          markReplayStarted();
          await replayGate;
          return { status: "halted" as const, steps: "2", actualScore: "0" };
        },
      };
      return new ReplaySupervisor(localService, { ...options, executor: blockingExecutor });
    },
  });
  context.after(async () => { releaseReplay(); await runtime.close(); });
  await replayStarted;

  let closed = false;
  const closing = runtime.close().then(code => { closed = true; return code; });
  await new Promise(resolveWait => setTimeout(resolveWait, 25));
  assert.equal(closed, false, "runtime keeps SQLite open while its active replay settles");
  releaseReplay();
  assert.equal(await closing, 0);
  const reopened = new LocalDomainService(db);
  context.after(() => { try { reopened.close(); } catch { /* already closed */ } });
  assert.deepEqual(reopened.reportEvidence("runtime-wasm-replay-submission").winners,
    [{ candidateId, claimedScore: "0", replayState: "replayed", actualScore: "0" }]);
});

test("local runtime supplies the Node WASM executor for winner replay", async context => {
  const f = await fixture(context);
  let executor: unknown;
  const runtime = await startLocalRuntime({
    projectRoot: ROOT,
    databasePath: join(f.directory, "wasm-replay.sqlite"),
    objectDirectory: join(f.directory, "wasm-replay-objects"),
    evaluatorManifestPath: f.manifestPath,
    nativeWorkerPath: NATIVE,
    port: 0,
    replaySupervisorFactory: (_service, options) => {
      executor = options.executor;
      return { start() {}, stop: async () => {} };
    },
  });
  context.after(async () => { await runtime.close(); });
  assert.ok(executor instanceof WasmReplayExecutor);
});
