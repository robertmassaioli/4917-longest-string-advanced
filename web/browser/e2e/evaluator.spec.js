import { expect, test } from "@playwright/test";
import Protobuf from "../../../shared/generated/proto/longest_string/v1/transport_pb.js";
import Runs from "../../../shared/generated/proto/longest_string/v1/runs_pb.js";

async function openDiagnostics(page) {
  await page.locator(".diagnostic-lab > summary").click();
}

async function setRangeCount(page, count, { backend, intensity, requestRanges = 1, cpuWorkers = 1 } = {}) {
  await page.goto("/run-configuration");
  await page.locator('input[name="run-type"][value="count"]').check();
  await page.locator("#solve-count").fill(String(count));
  await page.locator("#solve-requested-ranges").fill(String(requestRanges));
  await page.locator("#solve-cpu-workers").selectOption(String(cpuWorkers));
  if (backend) await page.locator("#solve-backend").selectOption(backend);
  if (intensity) await page.locator("#solve-intensity").selectOption(intensity);
  await installSavedSpeedTest(page, backend === "gpu" ? "gpu" : "cpu");
  await page.goto("/");
}

async function configureRunType(page, type, configure = async () => {}) {
  await page.goto("/run-configuration");
  const radioValue = type === "deadline" ? "count" : type;
  await page.locator(`input[name="run-type"][value="${radioValue}"]`).check();
  if (type === "deadline") {
    await page.locator("#solve-until-condition").selectOption("deadline");
  }
  await configure();
  await installSavedSpeedTest(page);
  await page.goto("/");
}

const CANDIDATE_RANGE_SIZE = 1n << 36n;

function accountSessionFixture(authenticated) {
  const response = new Protobuf.AccountSessionResponse().setAuthenticated(authenticated);
  return { status: authenticated ? 200 : 401, contentType: "application/protobuf",
    body: Buffer.from(response.serializeBinary()) };
}

const fulfillAccountSession = (route, authenticated) => route.fulfill(accountSessionFixture(authenticated));

function decodeSubmission(request) {
  const value = Runs.SubmitCandidateRangeBatchRequest.deserializeBinary(request.postDataBuffer()).toObject().submissionsList[0];
  return { ...value, assignment: value.assignment };
}

function decodeBatchSubmission(request) {
  const value = Runs.SubmitCandidateRangeBatchRequest.deserializeBinary(request.postDataBuffer()).toObject();
  return value.submissionsList;
}

function contributionLeaderboardFixture() {
  const totals = (search, validation, total) => new Protobuf.ContributionTotals()
    .setSearch(search).setValidation(validation).setTotal(total);
  const row = new Protobuf.ContributionRow().setRank(1).setAlias("<volunteer>").setAliasSelected(true)
    .setRobohashId("00000000-0000-4000-8000-000000000001")
    .setLifetime(totals("9007199254740993", "2", "9007199254740995"))
    .setLast30Days(totals("8", "1", "9"));
  const response = new Protobuf.ContributionLeaderboardResponse().setRefreshedAtMs("1800000000000").setRowsList([row]);
  return { status: 200, contentType: "application/protobuf", body: Buffer.from(response.serializeBinary()) };
}

async function readRunStatus(page) {
  return page.evaluate(async () => {
    const { runsProtobuf: P } = await import("/protobuf-api.js");
    const saved = JSON.parse(localStorage.getItem("p18-browser-solve-run-v3"));
    const response = await fetch(`/api/v1/campaigns/${encodeURIComponent(saved.campaignId)}?receiptLimit=100&evidenceLimit=100`, { headers: { Accept: "application/protobuf" } });
    const value = P.ReadAccountCampaignResponse.deserializeBinary(new Uint8Array(await response.arrayBuffer())).toObject();
    return { ...value, outstandingLeases: value.outstandingLeasesList, evidence: { items: value.evidenceList }, receipts: value.receiptsList.map(receipt => ({
      ...receipt,
      state: receipt.state === P.SubmissionState.SUBMISSION_STATE_RECEIVED ? "received" : "",
      validation: receipt.validation === P.SubmissionValidation.SUBMISSION_VALIDATION_PENDING ? "pending" : "",
    })), evidenceList: value.evidenceList.map(item => ({ ...item,
      assurance: item.assurance === "" ? "unselected" : item.assurance })) };
  });
}

async function installSavedSpeedTest(page, backend = "cpu") {
  await page.evaluate(backend => {
    const gpu = backend === "gpu" ? { rate: 2_000_000_000_000, elapsedSeconds: 30 } : null;
    const cpu = backend === "cpu" ? { rate: 1_000_000_000_000, elapsedSeconds: 30 } : { rate: 500_000, elapsedSeconds: 30 };
    localStorage.setItem("p18-last-speed-test-v6", JSON.stringify({
      cpu, cpuMulticore: null, cpuWorkers: 1, gpu,
      recommendedBackend: backend, fastestCpuBackend: "cpu", fastestBackend: backend,
    }));
  }, backend);
}

async function startRun(page) {
  await page.locator("#solve-unit").click();
  const ready = page.getByRole("heading", { name: "Your run is ready" });
  try { await ready.waitFor({ timeout: 1_500 }); }
  catch { /* Continuing a saved assignment starts directly without a new preflight. */ }
  if (await ready.isVisible()) await page.getByRole("button", { name: "Continue", exact: true }).click();
}

async function mockAssignedSolveWorker(page, { gpuFailure = false, delayMs = 0 } = {}) {
  await page.addInitScript(({ gpuFailure, delayMs }) => {
    const NativeWorker = window.Worker;
    window.Worker = class TestWorker {
      constructor(url, options) {
        if (!String(url).includes("evaluator-worker.js")) return new NativeWorker(url, options);
        this.pending = null;
      }
      postMessage(message) {
        if (message.type !== "solve-unit") return;
        const active = message;
        if (gpuFailure && message.backend === "gpu") {
          setTimeout(() => this.onmessage?.({ data: { type: "error", message: "Injected GPU failure" } }), 0);
          return;
        }
        const width = (BigInt(message.assignment.interval.endId) - BigInt(message.assignment.interval.startId)).toString();
        this.onmessage?.({ data: { type: "solve-progress", completed: "0", total: width,
          ...(message.backend === "gpu" ? { backend: "webgpu" } : {}) } });
        const complete = async () => {
          this.pending = null;
          const { assignment } = active;
          const width = (BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId)).toString();
          const result = {
            protocolVersion: assignment.protocolVersion, kind: "unit-result",
            jobId: assignment.jobId, campaignId: assignment.campaignId,
            leaseGeneration: assignment.lease.generation,
            evaluator: assignment.evaluator,
            outcomes: { halted: "0", cycled: "0", pruned: width, errors: "0" },
            winnersByLength: {},
          };
          this.onmessage?.({ data: { type: "solve-result", poolProtocolVersion: active.poolProtocolVersion,
            chunkId: active.chunkId, chunkInterval: assignment.interval, result,
            backendUsed: "cpu", fallbackReason: null } });
        };
        const timer = setTimeout(() => void complete(), delayMs);
        this.pending = { timer, active };
      }
      terminate() { if (this.pending) clearTimeout(this.pending.timer); this.pending = null; }
    };
    const Worker = window.Worker;
    window.Worker = class CancellableTestWorker extends Worker {
      postMessage(message) {
        if (message.type === "cancel" && this.pending) {
          clearTimeout(this.pending.timer);
          const { active } = this.pending;
          this.pending = null;
          setTimeout(() => this.onmessage?.({ data: { type: "solve-cancelled",
            poolProtocolVersion: active.poolProtocolVersion, chunkId: active.chunkId } }), 0);
          return;
        }
        super.postMessage(message);
      }
    };
  }, { gpuFailure, delayMs });
}

let accountFixtureSequence = 0;

async function signInDevelopmentAccount(page, email = `new-volunteer-${process.pid}-${++accountFixtureSequence}@example.test`) {
  await page.goto("/");
  const magicLinkRequest = Array.from(new Protobuf.DevMagicLinkRequest().setEmail(email).serializeBinary());
  const response = await page.evaluate(async requestBytes => {
    const result = await fetch("/api/v1/dev/magic-link", { method: "POST",
      headers: { Accept: "application/protobuf", "Content-Type": "application/protobuf" },
      body: new Uint8Array(requestBytes) });
    return { status: result.status, contentType: result.headers.get("content-type"),
      body: Array.from(new Uint8Array(await result.arrayBuffer())) };
  }, magicLinkRequest);
  expect(response.status, `development sign-in link should be available: ${JSON.stringify(response.body)}`).toBe(200);
  expect(response.contentType).toContain("application/protobuf");
  const { url } = Protobuf.DevMagicLinkResponse.deserializeBinary(new Uint8Array(response.body)).toObject();
  await page.goto(url);
  const session = await page.request.get("/api/v1/account/session", { headers: { Accept: "application/protobuf" } });
  expect(session.status()).toBe(200);
  expect(session.headers()["content-type"]).toContain("application/protobuf");
  const sessionBody = Protobuf.AccountSessionResponse.deserializeBinary(new Uint8Array(await session.body())).toObject();
  expect(sessionBody.authenticated).toBe(true);
}

async function evaluate(page, { length, id }) {
  await page.goto("/");
  await openDiagnostics(page);
  await page.locator("#length").fill(String(length));
  await page.locator("#id").fill(id);
  await page.locator("#start").click();
  await expect(page.locator("#output")).toContainText('"outcome"', { timeout: 20_000 });
  return JSON.parse(await page.locator("#output").textContent());
}

async function evaluateAssignedUnit(page, assignment, backend, intensity = "balanced", progressIntervalMs,
  gpuBatchSize, gpuOptions) {
  return page.evaluate(({ assignment, backend, intensity, progressIntervalMs, gpuBatchSize, gpuOptions }) => new Promise((resolve, reject) => {
    const worker = new Worker(new URL("/evaluator-worker.js", location.href), { type: "module" });
    const progressMessages = [];
    const timeout = setTimeout(() => { worker.terminate(); reject(new Error("assigned-unit worker timed out")); }, 45_000);
    worker.onmessage = ({ data }) => {
      if (data.type === "solve-result") {
        clearTimeout(timeout); worker.terminate(); resolve({ ...data, progressMessages });
      } else if (data.type === "solve-progress") {
        progressMessages.push(data);
      } else if (data.type === "error") {
        clearTimeout(timeout); worker.terminate(); reject(new Error(data.message));
      } else if (data.type === "solve-cancelled" || data.type === "solve-time-expired") {
        clearTimeout(timeout); worker.terminate(); reject(new Error(data.type));
      }
    };
    worker.onerror = event => { clearTimeout(timeout); worker.terminate(); reject(new Error(event.message)); };
    worker.postMessage({ type: "solve-unit", assignment, backend, intensity, progressIntervalMs,
      gpuBatchSize, gpuOptions, remainingMs: null, deadlineEpochMs: null });
  }), { assignment, backend, intensity, progressIntervalMs, gpuBatchSize, gpuOptions });
}

async function evaluateCpuFixtures(page, fixtures) {
  await page.goto("/");
  return page.evaluate(fixtures => new Promise((resolve, reject) => {
    const worker = new Worker(new URL("/evaluator-worker.js", location.href), { type: "module" });
    const results = [];
    let index = 0;
    const timeout = setTimeout(() => { worker.terminate(); reject(new Error("WASM fixture worker timed out")); }, 30_000);
    const finish = error => {
      clearTimeout(timeout);
      worker.terminate();
      if (error) reject(error);
      else resolve(results);
    };
    worker.onerror = event => finish(new Error(event.message));
    worker.onmessage = ({ data }) => {
      if (data.type === "error") { finish(new Error(data.message)); return; }
      if (data.type !== "result") return;
      const fixture = fixtures[index++];
      results.push({ name: fixture.name, backend: data.backend, status: data.status,
        steps: data.steps, outputCharacters: data.outputCharacters });
      if (index === fixtures.length) finish();
      else sendNext();
    };
    const sendNext = () => {
      const fixture = fixtures[index];
      const id = fixture.program.reduce((value, nibble) => value * 16n + BigInt(nibble), 0n).toString();
      worker.postMessage({ type: "evaluate", id, length: fixture.program.length, cpuBudget: 100_000 });
    };
    sendNext();
  }), fixtures);
}

function syntheticAssignment(length, startId, endId) {
  return {
    protocolVersion: 3, kind: "assigned-interval", jobId: `test-job-${length}-${startId}`,
    campaignId: "demo-length-2", runId: `test-run-${length}-${startId}`, length,
    interval: { startId: String(startId), endId: String(endId) }, lease: { generation: "1" },
    evaluator: { semanticsRevision: "4917-machine-v1", buildId: "playwright-test" },
  };
}

function pageItems(page) {
  return Array.isArray(page) ? page : page?.items ?? [];
}

test("WASM CPU evaluates a halting output program in the worker", async ({ page }) => {
  const result = await evaluate(page, { length: 2, id: "143" });
  expect(result).toMatchObject({
    outcome: "halted",
    backend: "wasm",
    steps: "2",
    outputCharacters: "2",
  });
});

test("WASM CPU reports a complete-state cycle", async ({ page }) => {
  const result = await evaluate(page, { length: 2, id: "208" });
  expect(result).toMatchObject({
    outcome: "cycled",
    backend: "wasm",
    steps: "1",
    outputCharacters: "0",
  });
});

test("WASM CPU matches native C instruction, branch, cycle, and self-modification fixtures", async ({ page }) => {
  const fixtures = [
    ...Array.from({ length: 16 }, (_, opcode) => ({
      name: `opcode-${opcode}`, program: opcode === 0 ? [0] : opcode === 8 ? [8, 1]
        : [11, 12, 14, 15].includes(opcode) ? [opcode, 2, 0] : [opcode, 0],
      status: opcode === 13 ? 1 : 0,
      steps: opcode === 0 || opcode === 13 ? "1" : "2",
      outputCharacters: opcode === 8 ? "1" : "0",
    })),
    { name: "branch-14-taken-at-zero", program: [14, 3, 0, 0], status: 0, steps: "2", outputCharacters: "0" },
    { name: "branch-15-not-taken-at-zero", program: [15, 3, 0, 0], status: 0, steps: "2", outputCharacters: "0" },
    { name: "branch-14-not-taken-after-increment", program: [3, 14, 5, 0], status: 0, steps: "3", outputCharacters: "0" },
    { name: "branch-15-taken-after-increment", program: [3, 15, 5, 0, 0, 0], status: 0, steps: "3", outputCharacters: "0" },
    { name: "cycle-after-output", program: [8, 1, 13, 0], status: 1, steps: "2", outputCharacters: "1" },
    { name: "self-modifying-memory", program: [11, 4, 13, 4, 8, 15, 0], status: 0, steps: "3", outputCharacters: "0" },
  ];
  const actual = await evaluateCpuFixtures(page, fixtures);
  expect(actual).toEqual(fixtures.map(({ name, status, steps, outputCharacters }) => ({
    name, backend: "wasm", status, steps, outputCharacters,
  })));
});

test("assigned CPU preserves every tied winner in a two-ID interval", async ({ page }) => {
  await page.goto("/");
  // `4 8 8 D 2 F` prints 93 characters and halts, whatever the later cells hold.
  const start = 0x488d_2f00_0000_0001n;
  const cpu = await evaluateAssignedUnit(page, syntheticAssignment(16, start, start + 2n), "cpu", "high");
  expect(cpu.result.outcomes).toEqual({ halted: "2", cycled: "0", pruned: "0", errors: "0" });
  expect(cpu.result.winnersByLength).toEqual({
    "16": { bestScore: "93", winners: [{ id: String(start) }, { id: String(start + 1n) }] },
  });
});

test("invalid candidate IDs are rejected before a worker starts", async ({ page }) => {
  await page.goto("/");
  await openDiagnostics(page);
  await page.locator("#length").fill("1");
  await page.locator("#id").fill("16");
  await page.locator("#start").click();
  await expect(page.locator("#output")).toHaveText("candidate ID is outside its declared length");
  await expect(page.locator("#cancel")).toBeDisabled();
});

test("volunteer page renders its visual baseline", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1, name: "Help search for the longest-running program." })).toBeVisible();
  await expect(page.locator("#solve-unit")).toBeDisabled();
  await expect(page.getByText("An account is required to participate.")).toBeVisible();
  await expect(page).toHaveScreenshot("volunteer-page.png");
});

test("local server serves the Solve configuration module", async ({ page }) => {
  await page.goto("/");
  const response = await page.request.get("/solve-config.js");
  expect(response.ok()).toBe(true);
  expect(response.headers()["content-type"]).toContain("javascript");
  expect(await response.text()).toContain("buildRunStopCondition");
});

test("automatic assigned-unit GPU failure discards the attempt and completes the whole unit on CPU", async ({ page }) => {
  await mockAssignedSolveWorker(page, { gpuFailure: true });
  await signInDevelopmentAccount(page);
  await page.goto("/");
  await setRangeCount(page, "1", { backend: "auto" });
  await startRun(page);
  await expect(page.locator("#solve-output")).toContainText(`Received: ${CANDIDATE_RANGE_SIZE}`, { timeout: 30_000 });
  await expect(page.locator("#solve-backend-status")).toContainText("completed with WASM CPU");
  const runId = await page.evaluate(() => JSON.parse(localStorage.getItem("p18-browser-solve-run-v3")).runId);
  const status = await readRunStatus(page);
  expect(pageItems(status.receipts)).toHaveLength(1);
  expect(status.submittedCandidates).toBe(CANDIDATE_RANGE_SIZE.toString());
  expect(pageItems(status.evidence).every(item => item.assurance === "unselected")).toBe(true);
});

test("explicit GPU failure offers same-run CPU retry without a new assignment", async ({ page }) => {
  const leases = [];
  const submissions = [];
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/v1\/campaigns\/[^/]+\/leases$/.test(request.url())) leases.push(leases.length);
    if (request.method() === "POST" && /\/api\/v1\/campaigns\/[^/]+\/results:batch$/.test(request.url())) submissions.push(decodeSubmission(request));
  });
  await mockAssignedSolveWorker(page, { gpuFailure: true });
  await signInDevelopmentAccount(page);
  await page.goto("/");
  await setRangeCount(page, "1", { backend: "gpu" });
  await startRun(page);
  await expect(page.locator("#solve-switch-cpu")).toBeVisible({ timeout: 10_000 });
  expect(leases).toHaveLength(1);
  expect(submissions).toHaveLength(0);
  const failedAssignment = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("p18-browser-solve-run-v3")).activeAssignment);

  await page.locator("#solve-switch-cpu").click();
  await page.goto("/run-configuration");
  await page.locator("#solve-backend").selectOption("cpu");
  await page.locator("#solve-cpu-workers").selectOption("1");
  await page.goto("/");
  await startRun(page);
  await expect(page.locator("#solve-output")).toContainText(`Received: ${CANDIDATE_RANGE_SIZE}`, { timeout: 20_000 });
  expect(leases.length).toBeGreaterThanOrEqual(1);
  expect(submissions).toHaveLength(1);
  expect(submissions[0].assignment.jobId).toBe(failedAssignment.jobId);
});

test("CPU completes a full candidate range with a durable pending-validation receipt", async ({ page }) => {
  await mockAssignedSolveWorker(page);
  await signInDevelopmentAccount(page);
  await page.goto("/");
  await setRangeCount(page, "1", { backend: "cpu" });
  await startRun(page);
  await expect(page.locator("#solve-output")).toContainText(`Received: ${CANDIDATE_RANGE_SIZE}`, { timeout: 30_000 });
  const runId = await page.evaluate(() => JSON.parse(localStorage.getItem("p18-browser-solve-run-v3")).runId);
  const status = await readRunStatus(page);
  expect(pageItems(status.receipts)).toHaveLength(1);
  expect(pageItems(status.receipts)[0].validation).toBe("pending");
  expect(pageItems(status.evidence)[0].assurance).toBe("unselected");
});

test("live view shows the current seven-nibble prefix and restores allocation counts after reload", async ({ page }) => {
  await mockAssignedSolveWorker(page, { delayMs: 15_000 });
  await signInDevelopmentAccount(page);
  await page.goto("/");
  await setRangeCount(page, "2", { backend: "cpu", requestRanges: 2 });
  await startRun(page);
  await page.locator('a[href="/live-run"]').first().click();

  await expect(page.locator(".live-prefix-block code")).toHaveText(/^[0-9A-F]{7}$/);
  const prefix = await page.evaluate(() => JSON.parse(localStorage.getItem("p18-browser-solve-run-v3")).activeAssignment.prefix);
  await expect(page.locator(".live-prefix-block code")).toHaveText(prefix.toUpperCase());
  await expect(page.locator(".live-allocation-block strong").nth(0)).toHaveText("2");
  await expect(page.locator(".live-allocation-block strong").nth(1)).toHaveText("2");
  await expect(page.locator(".live-compute-method")).toHaveText("Using WASM · 1 core");

  await page.locator("#pause-solve").click();
  await expect(page.locator(".live-progress-badge")).toContainText("Paused");
  await page.reload();
  await expect(page.locator(".live-prefix-block code")).toHaveText(prefix.toUpperCase());
  await expect(page.locator(".live-allocation-block strong").nth(0)).toHaveText("2");
  await expect(page.locator(".live-allocation-block strong").nth(1)).toHaveText("2");
  await expect(page.locator(".live-compute-method")).toHaveText("Using WASM · 1 core");
});

for (const methodCase of [
  { name: "multicore WASM", backend: "cpu", cpuWorkers: 2, expected: "Using WASM · 2 cores" },
  { name: "WebGPU", backend: "gpu", cpuWorkers: 1, expected: "Using WebGPU" },
]) {
  test(`live view identifies ${methodCase.name} while processing a range`, async ({ page }) => {
    await mockAssignedSolveWorker(page, { delayMs: 15_000 });
    await signInDevelopmentAccount(page);
    await page.goto("/");
    await setRangeCount(page, "1", { backend: methodCase.backend, cpuWorkers: methodCase.cpuWorkers });
    if (methodCase.cpuWorkers > 1) {
      await page.evaluate(() => {
        const speed = JSON.parse(localStorage.getItem("p18-last-speed-test-v6"));
        speed.cpuWorkers = 2;
        speed.cpuMulticore = { rate: 1_000_000, elapsedSeconds: 30 };
        speed.fastestCpuBackend = "cpu-multicore";
        speed.fastestBackend = "cpu-multicore";
        localStorage.setItem("p18-last-speed-test-v6", JSON.stringify(speed));
      });
    }
    await startRun(page);
    await page.locator('a[href="/live-run"]').first().click();
    await expect(page.locator(".live-compute-method")).toHaveText(methodCase.expected);
    await expect(page.locator(".live-prefix-block code")).toHaveText(/^[0-9A-F]{7}$/);
    await page.locator("#pause-solve").click();
    await expect(page.locator(".live-progress-badge")).toContainText("Paused");
  });
}

test("fast client processes all leased ranges sequentially and uploads one batch", async ({ page }) => {
  await mockAssignedSolveWorker(page);
  await signInDevelopmentAccount(page);
  const batches = [];
  let singleSubmissions = 0, leases = 0, queueAtBatch;
  await page.route("**/api/v1/campaigns/*/results:batch", async route => {
    queueAtBatch = await page.evaluate(async () => {
      const { getPendingUploads } = await import("/upload-queue.js");
      return (await getPendingUploads()).map(record => record.submissionId);
    });
    await route.continue();
  });
  page.on("request", request => {
    if (request.method() !== "POST") return;
    if (/\/api\/v1\/campaigns\/[^/]+\/leases$/.test(request.url())) leases++;
    if (/\/api\/v1\/campaigns\/[^/]+\/results:batch$/.test(request.url())) batches.push(decodeBatchSubmission(request));
    if (/\/api\/v1\/runs\/[^/]+\/results$/.test(request.url())) singleSubmissions++;
  });
  await page.goto("/");
  await setRangeCount(page, "2", { backend: "cpu", requestRanges: 2 });
  await startRun(page);
  await expect(page.locator("#solve-output")).toContainText(`Received: ${2n * CANDIDATE_RANGE_SIZE}`, { timeout: 30_000 });
  expect(leases).toBe(1);
  expect(batches).toHaveLength(1);
  expect(batches[0]).toHaveLength(2);
  expect(singleSubmissions).toBe(0);
  expect(queueAtBatch).toHaveLength(2);
  expect(new Set(batches[0].map(item => item.assignment.prefix)).size).toBe(2);
});

test("client with a range estimate over thirty minutes uploads each completed result promptly", async ({ page }) => {
  await mockAssignedSolveWorker(page);
  await signInDevelopmentAccount(page);
  let singleSubmissions = 0, batchSubmissions = 0;
  page.on("request", request => {
    if (request.method() !== "POST") return;
    if (/\/api\/v1\/campaigns\/[^/]+\/results:batch$/.test(request.url())) batchSubmissions++;
    if (/\/api\/v1\/runs\/[^/]+\/results$/.test(request.url())) singleSubmissions++;
  });
  await page.goto("/run-configuration");
  await page.locator('input[name="run-type"][value="count"]').check();
  await page.locator("#solve-count").fill("1");
  await page.locator("#solve-requested-ranges").fill("5");
  await page.locator("#solve-cpu-workers").selectOption("1");
  await page.locator("#solve-backend").selectOption("cpu");
  await installSavedSpeedTest(page, "cpu");
  await page.evaluate(() => {
    const speed = JSON.parse(localStorage.getItem("p18-last-speed-test-v6"));
    speed.cpu.rate = Math.floor(Number(1n << 36n) * 1000 / (45 * 60 * 1000));
    localStorage.setItem("p18-last-speed-test-v6", JSON.stringify(speed));
  });
  await page.goto("/");
  await startRun(page);
  await expect(page.locator("#solve-output")).toContainText(`Received: ${CANDIDATE_RANGE_SIZE}`, { timeout: 30_000 });
  expect(singleSubmissions).toBe(0);
  expect(batchSubmissions).toBe(1);
});

test("immediate-result setting sends one-item batches while assigned ranges remain", async ({ page }) => {
  await mockAssignedSolveWorker(page);
  await signInDevelopmentAccount(page);
  const batches = [];
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/v1\/campaigns\/[^/]+\/results:batch$/.test(request.url()))
      batches.push(decodeBatchSubmission(request));
  });
  await page.goto("/run-configuration");
  await page.locator('input[name="run-type"][value="count"]').check();
  await page.locator("#solve-count").fill("3");
  await page.locator("#solve-requested-ranges").fill("3");
  await page.locator("#solve-immediate-results").check();
  await page.locator("#solve-cpu-workers").selectOption("1");
  await page.locator("#solve-backend").selectOption("cpu");
  await installSavedSpeedTest(page, "cpu");
  await page.goto("/");
  await startRun(page);
  await expect(page.locator("#solve-output")).toContainText(`Received: ${3n * CANDIDATE_RANGE_SIZE}`, { timeout: 30_000 });
  expect(batches).toHaveLength(3);
  expect(batches.map(batch => batch.length)).toEqual([1, 1, 1]);
});

test("count mode allocates full candidate ranges and resumes the same local configuration after reload", async ({ page }) => {
  await mockAssignedSolveWorker(page);
  await signInDevelopmentAccount(page);
  const assignments = [];
  const acknowledgements = [];
  let guestSessions = 0;
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith("/api/v1/guest-session")) guestSessions++;
    if (request.method() === "POST" && /\/api\/v1\/campaigns\/[^/]+\/results:batch$/.test(request.url()))
      assignments.push(...decodeBatchSubmission(request).map(item => item.assignment));
  });
  await page.route("**/api/v1/campaigns/*/results:batch", async route => {
    const response = await route.fetch();
    const decoded = Runs.SubmitCandidateRangeBatchResponse.deserializeBinary(new Uint8Array(await response.body())).toObject();
    acknowledgements.push(...decoded.outcomesList);
    await route.fulfill({ response });
  });
  await page.goto("/");
  await setRangeCount(page, "100", { backend: "auto", intensity: "high" });
  await startRun(page);
  await expect(page.locator("#solve-output")).toContainText(`Received: ${100n * CANDIDATE_RANGE_SIZE}`, { timeout: 30_000 });
  await expect(page.locator("#solve-output")).toContainText("Completed locally:");
  expect(assignments).toHaveLength(100);
  const total = assignments.reduce((sum, assignment) => {
    expect(assignment.prefix).toMatch(/^[0-9a-f]{7}$/);
    return sum + CANDIDATE_RANGE_SIZE;
  }, 0n);
  expect(total).toBe(100n * CANDIDATE_RANGE_SIZE);
  expect(new Set(assignments.map(assignment => assignment.campaignId))).toEqual(new Set(["longest-program-search-v1"]));
  const campaignId = assignments[0].campaignId;
  expect(guestSessions).toBe(0);

  await page.reload();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("p18-browser-solve-run-v3")).campaignId)).toBe(campaignId);
  await page.goto("/run-configuration");
  await expect(page.locator("#solve-backend")).toHaveValue("auto");
  await expect(page.locator("#solve-intensity")).toHaveValue("high");
  const leaseCountBefore = assignments.length;
  await page.waitForTimeout(300);
  expect(assignments).toHaveLength(leaseCountBefore);
  expect(guestSessions).toBe(0);
  const status = await readRunStatus(page);
  expect(status.submittedCandidates).toBe((100n * CANDIDATE_RANGE_SIZE).toString());
  expect(status.outstandingCandidates).toBe("0");
  expect(status.outstandingUnits).toBe(0);
  expect(status.outstandingLeases).toHaveLength(0);
  expect(status.pendingIngestionCount).toBe(0);
  const retainedReceipts = pageItems(status.receipts);
  expect(retainedReceipts.length).toBeLessThanOrEqual(100);
  expect(retainedReceipts.every(receipt => receipt.validation === "pending")).toBe(true);
  expect(pageItems(status.evidence).length).toBeLessThanOrEqual(retainedReceipts.length);
  expect(pageItems(status.evidence).every(evidence => evidence.assurance === "unselected")).toBe(true);
  expect(acknowledgements).toHaveLength(100);
  expect(acknowledgements.every(outcome => [
    Runs.BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_ACCEPTED,
    Runs.BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_ALREADY_RECORDED,
  ].includes(outcome.status) && outcome.receipt?.state === Runs.SubmissionState.SUBMISSION_STATE_RECEIVED &&
    outcome.receipt.validation === Runs.SubmissionValidation.SUBMISSION_VALIDATION_PENDING)).toBe(true);
});

test("an active assigned range completes within its lease without extra lease requests", async ({ page }) => {
  await mockAssignedSolveWorker(page, { delayMs: 1_800 });
  await signInDevelopmentAccount(page);
  let renewals = 0;
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/v1\/campaigns\/[^/]+\/leases$/.test(request.url())) renewals++;
  });
  await page.goto("/");
  await setRangeCount(page, "1", { backend: "cpu" });
  await startRun(page);
  await expect(page.locator("#solve-output")).toContainText(`Received: ${CANDIDATE_RANGE_SIZE}`, { timeout: 15_000 });
  expect(renewals).toBe(1);
  const completedLeaseRequestCount = renewals;
  await page.waitForTimeout(400);
  expect(renewals).toBe(completedLeaseRequestCount);
  const runId = await page.evaluate(() => JSON.parse(localStorage.getItem("p18-browser-solve-run-v3")).runId);
  const status = await readRunStatus(page);
  expect(status.submittedCandidates).toBe(CANDIDATE_RANGE_SIZE.toString());
  expect(status.outstandingCandidates).toBe("0");
  expect(status.outstandingUnits).toBe(0);
  expect(status.outstandingLeases).toHaveLength(0);
  expect(status.pendingIngestionCount).toBe(0);
  expect(pageItems(status.receipts).length).toBeLessThanOrEqual(1);
  expect(pageItems(status.receipts).every(receipt => receipt.validation === "pending")).toBe(true);
});

test("a matching durable acknowledgement clears the one-item queue before the next lease", async ({ page }) => {
  await mockAssignedSolveWorker(page);
  await signInDevelopmentAccount(page);
  const events = [];
  let queueAtSecondLease;
  let finishFirstResponse;
  let firstResponseReached;
  const firstResponseReady = new Promise(resolve => { firstResponseReached = resolve; });
  const releaseFirstResponse = new Promise(resolve => { finishFirstResponse = resolve; });
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/v1\/campaigns\/[^/]+\/leases$/.test(request.url())) events.push("lease");
  });
  await page.route("**/api/v1/campaigns/*/leases", async route => {
    if (events.filter(event => event === "lease").length === 2) {
      queueAtSecondLease = await page.evaluate(async () => {
        const { getPendingUpload } = await import("/upload-queue.js");
        return getPendingUpload();
      });
    }
    await route.continue();
  });
  await page.route("**/api/v1/campaigns/*/results:batch", async route => {
    const response = await route.fetch();
    if (events.filter(event => event === "lease").length === 1) {
      firstResponseReached();
      await releaseFirstResponse;
    }
    await route.fulfill({ response });
  });
  await page.goto("/");
  await setRangeCount(page, "2");
  await startRun(page);
  await firstResponseReady;
  await expect(page.locator("#solve-upload-status")).toContainText("Uploading 1 saved candidate-range result in one batch request");
  expect(events.filter(event => event === "lease")).toHaveLength(1);
  const queuedBeforeAck = await page.evaluate(async () => {
    const { getPendingUpload } = await import("/upload-queue.js");
    return getPendingUpload();
  });
  expect(queuedBeforeAck).not.toBeNull();
  const queueLimits = await page.evaluate(async () => {
    const { getPendingUpload, putPendingUpload, deletePendingUploads, MAX_UPLOAD_RECORD_BYTES } = await import("/upload-queue.js");
    const current = (await getPendingUpload()).payload;
    const oversized = { ...current, result: { ...current.result, padding: "x".repeat(MAX_UPLOAD_RECORD_BYTES) } };
    const sizeError = await putPendingUpload(oversized).then(() => null, error => error.message);
    let fullError = null;
    const added = [];
    for (let index = 0; index < 5; index++) {
      const next = { ...current, submissionId: crypto.randomUUID() };
      const error = await putPendingUpload(next).then(() => null, failure => failure.message);
      if (error) { fullError = error; break; }
      added.push(next.submissionId);
    }
    await deletePendingUploads(added);
    return { sizeError, fullError };
  });
  expect(queueLimits.sizeError).toContain("exceeds 1048576 bytes");
  expect(queueLimits.fullError).toContain("Upload queue is full");

  finishFirstResponse();
  await expect(page.locator("#solve-upload-status")).toContainText("durable server receipt", { timeout: 10_000 });
  // The client requests exactly the configured number of complete ranges.
  await expect.poll(() => events.filter(event => event === "lease").length).toBe(2);
  expect(queueAtSecondLease).toBeNull();
  const queueAfterCompletion = await page.evaluate(async () => {
    const { getPendingUpload } = await import("/upload-queue.js");
    return getPendingUpload();
  });
  expect(queueAfterCompletion).toBeNull();
  const status = await page.evaluate(async () => {
    const saved = JSON.parse(localStorage.getItem("p18-browser-solve-run-v3"));
    const { runsProtobuf: P } = await import("/protobuf-api.js");
    const response = await fetch(`/api/v1/campaigns/${encodeURIComponent(saved.campaignId)}?receiptLimit=100`, { headers: { Accept: "application/protobuf" } });
    return P.ReadAccountCampaignResponse.deserializeBinary(new Uint8Array(await response.arrayBuffer())).toObject();
  });
  expect(status.submittedCandidates).toBe((2n * CANDIDATE_RANGE_SIZE).toString());
  expect(status.outstandingLeasesList).toHaveLength(0);
  expect(status.receiptsList.length).toBeLessThanOrEqual(2);
  expect(status.receiptsList.every(receipt => receipt.validation === Runs.SubmissionValidation.SUBMISSION_VALIDATION_PENDING)).toBe(true);
});

test("lost upload response retries the same durable receipt after reload without another lease", async ({ page }) => {
  await mockAssignedSolveWorker(page);
  await signInDevelopmentAccount(page);
  const submissions = [];
  let leaseCount = 0;
  let firstAttempt = true;
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/v1\/campaigns\/[^/]+\/leases$/.test(request.url())) leaseCount++;
    if (request.method() === "POST" && /\/api\/v1\/campaigns\/[^/]+\/results:batch$/.test(request.url())) submissions.push(decodeSubmission(request));
  });
  await page.route("**/api/v1/campaigns/*/results:batch", async route => {
    if (firstAttempt) {
      firstAttempt = false;
      await route.fetch(); // The server commits receipt+outbox, then the browser loses the response.
      await route.abort();
    } else {
      await route.continue();
    }
  });
  await page.goto("/");
  await setRangeCount(page, "1");
  await startRun(page);
  await expect(page.locator("#solve-upload-status")).toContainText("Upload remains queued locally");
  const savedBeforeReload = await page.evaluate(async () => {
    const { getPendingUpload } = await import("/upload-queue.js");
    const record = await getPendingUpload();
    return record && { submissionId: record.submissionId, payload: record.payload, bytes: record.byteLength };
  });
  expect(savedBeforeReload.bytes).toBeGreaterThan(0);
  expect(savedBeforeReload.bytes).toBeLessThanOrEqual(1_048_576);
  expect(leaseCount).toBe(1);
  expect(submissions).toHaveLength(1);

  await page.reload();
  await expect(page.locator("#solve-upload-status")).toContainText("durable server receipt", { timeout: 10_000 });
  expect(submissions).toHaveLength(2);
  expect(submissions[1]).toEqual(submissions[0]);
  expect(leaseCount).toBe(1);
  const savedAfterReload = await page.evaluate(async () => {
    const { getPendingUpload } = await import("/upload-queue.js");
    return getPendingUpload();
  });
  expect(savedAfterReload).toBeNull();
  const status = await readRunStatus(page);
  expect(status.submittedCandidates).toBe(CANDIDATE_RANGE_SIZE.toString());
  expect(status.outstandingLeases).toHaveLength(0);
  expect(pageItems(status.receipts).length).toBeLessThanOrEqual(1);
  expect(pageItems(status.receipts).every(receipt => receipt.validation === "pending")).toBe(true);
});

test("offline pending upload survives reload and reconnect without resuming computation", async ({ page }) => {
  await mockAssignedSolveWorker(page);
  await signInDevelopmentAccount(page);
  let leaseCount = 0;
  let resultAttempts = 0;
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/v1\/campaigns\/[^/]+\/leases$/.test(request.url())) leaseCount++;
    if (request.method() === "POST" && /\/api\/v1\/campaigns\/[^/]+\/results:batch$/.test(request.url())) resultAttempts++;
  });
  await page.route("**/api/v1/campaigns/*/results:batch", route => route.abort());
  await page.goto("/");
  await setRangeCount(page, "2");
  await startRun(page);
  await expect(page.locator("#solve-upload-status")).toContainText("Upload remains queued locally");
  expect(leaseCount).toBe(1);

  await page.reload();
  await expect(page.locator("#solve-upload-status")).toContainText("Upload remains queued locally");
  expect(leaseCount).toBe(1);
  await page.unroute("**/api/v1/campaigns/*/results:batch");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.locator("#solve-upload-status")).toContainText("durable server receipt", { timeout: 10_000 });
  expect(resultAttempts).toBeGreaterThanOrEqual(2);
  expect(leaseCount).toBe(1);
});

test("stopping keeps an already-completed queued result eligible for receipt", async ({ page }) => {
  await mockAssignedSolveWorker(page);
  await signInDevelopmentAccount(page);
  let leaseCount = 0;
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/v1\/campaigns\/[^/]+\/leases$/.test(request.url())) leaseCount++;
  });
  await page.route("**/api/v1/campaigns/*/results:batch", route => route.abort());
  await page.goto("/");
  await setRangeCount(page, "1");
  await startRun(page);
  await expect(page.locator("#solve-upload-status")).toContainText("Upload remains queued locally");
  const queued = await page.evaluate(async () => {
    const { getPendingUpload } = await import("/upload-queue.js");
    return getPendingUpload();
  });
  expect(queued).not.toBeNull();
  await page.locator("#stop-solve").click();
  await expect(page.locator("#stop-solve")).toBeDisabled();
  await page.unroute("**/api/v1/campaigns/*/results:batch");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.locator("#solve-upload-status")).toContainText("durable server receipt recorded", { timeout: 10_000 });
  expect(leaseCount).toBe(1);
  const retained = await page.evaluate(async () => {
    const { getPendingUpload } = await import("/upload-queue.js");
    return getPendingUpload();
  });
  expect(retained).toBeNull();
  const status = await readRunStatus(page);
  expect(pageItems(status.receipts)).toHaveLength(1);
  expect(status.submittedCandidates).toBe(CANDIDATE_RANGE_SIZE.toString());
});

test("pause retains the current lease and prevents new work until explicit resume", async ({ page }) => {
  await mockAssignedSolveWorker(page, { delayMs: 1_000 });
  await signInDevelopmentAccount(page);
  const leaseRequests = [];
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/v1\/campaigns\/[^/]+\/leases$/.test(request.url())) leaseRequests.push(leaseRequests.length);
  });
  await page.goto("/");
  await setRangeCount(page, "4");
  await startRun(page);
  await page.locator("#pause-solve").click();
  await expect(page.locator("#solve-output")).toContainText(/paused/i, { timeout: 10_000 });
  expect(leaseRequests).toHaveLength(1);
  await expect(page.locator("#resume-solve")).toBeEnabled();
  const pausedStatus = await readRunStatus(page);
  expect(pausedStatus.outstandingCandidates).toBe(CANDIDATE_RANGE_SIZE.toString());
  await page.locator("#resume-solve").click();
  await expect(page.locator("#solve-output")).toContainText(`Received: ${4n * CANDIDATE_RANGE_SIZE}`, { timeout: 15_000 });
  expect(new Set(leaseRequests).size).toBe(4);
});

test("stop cancels at an evaluator slice boundary, keeps full receipts, and blocks later dispatch", async ({ page }) => {
  await mockAssignedSolveWorker(page);
  await signInDevelopmentAccount(page);
  const leaseRequests = [];
  let releaseResult;
  let resultSeenResolve;
  const resultSeen = new Promise(resolve => { resultSeenResolve = resolve; });
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/v1\/campaigns\/[^/]+\/leases$/.test(request.url())) leaseRequests.push(leaseRequests.length);
  });
  await page.route("**/api/v1/campaigns/*/results:batch", async route => {
    const response = await route.fetch();
    resultSeenResolve();
    await new Promise(resolve => { releaseResult = resolve; });
    await route.fulfill({ response });
  });
  await page.goto("/");
  await setRangeCount(page, "4");
  await startRun(page);
  await resultSeen;
  await page.locator("#stop-solve").click();
  releaseResult();
  await expect(page.locator("#solve-output")).toContainText(/stopped/i, { timeout: 10_000 });
  expect(leaseRequests).toHaveLength(1);
  const status = await readRunStatus(page);
  expect(status.submittedCandidates).toBe(CANDIDATE_RANGE_SIZE.toString());
  expect(status.outstandingCandidates).toBe("0");
});

test("hidden page pauses after the current unit and returning requires explicit resume", async ({ page }) => {
  await mockAssignedSolveWorker(page, { delayMs: 1_000 });
  await signInDevelopmentAccount(page);
  const leaseRequests = [];
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/v1\/campaigns\/[^/]+\/leases$/.test(request.url())) leaseRequests.push(leaseRequests.length);
  });
  await page.goto("/");
  await setRangeCount(page, "3");
  await startRun(page);
  await expect.poll(() => leaseRequests.length).toBe(1);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.locator("#solve-output")).toContainText(/paused/i, { timeout: 10_000 });
  expect(leaseRequests).toHaveLength(1);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForTimeout(300);
  expect(leaseRequests).toHaveLength(1);
  await page.locator("#resume-solve").click();
  await expect(page.locator("#solve-output")).toContainText(`Received: ${3n * CANDIDATE_RANGE_SIZE}`, { timeout: 15_000 });
  expect(new Set(leaseRequests).size).toBe(3);
});

test("duration expiry resolves the worker and dispatches no later lease", async ({ page }) => {
  await signInDevelopmentAccount(page);
  let leaseCount = 0;
  let resultCount = 0;
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/v1\/campaigns\/[^/]+\/leases$/.test(request.url())) leaseCount++;
    if (request.method() === "POST" && /\/api\/v1\/campaigns\/[^/]+\/results:batch$/.test(request.url())) resultCount++;
  });
  await page.route("**/evaluator-worker.js", route => route.fulfill({
    contentType: "text/javascript",
    body: `self.onmessage = ({data}) => { if (data.type === "solve-unit") self.postMessage({type: "solve-time-expired", poolProtocolVersion: data.poolProtocolVersion, chunkId: data.chunkId}); };`,
  }));
  await page.goto("/");
  await configureRunType(page, "duration", async () => {
    await page.locator("#solve-duration").fill("1");
    await page.locator("#solve-allowance").evaluate(element => {
      element.value = "1";
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
  });
  await startRun(page);
  await expect(page.locator("#solve-output")).toContainText(/paused/i, { timeout: 10_000 });
  expect(leaseCount).toBe(1);
  expect(resultCount).toBe(0);
  const runId = await page.evaluate(() => JSON.parse(localStorage.getItem("p18-browser-solve-run-v3")).runId);
  const status = await readRunStatus(page);
  expect(status.outstandingUnits).toBeGreaterThan(0);
});

test("Solve exposes the active length-16 campaign and full-range count bounds", async ({ page }) => {
  await page.goto("/run-configuration");
  await expect(page.locator(".campaign-summary")).toContainText("Longest-program search");
  await expect(page.locator(".campaign-summary")).toContainText("remaining 9 nibbles");
  await page.goto("/run-configuration");
  await expect(page.locator("#solve-count")).toHaveAttribute("max", "65536");
});

test("default local runtime leases one full candidate range from its length-16 campaign", async ({ page }) => {
  await mockAssignedSolveWorker(page);
  await signInDevelopmentAccount(page);
  const response = await page.request.get("/api/v1/campaigns", { headers: { Accept: "application/protobuf" } });
  expect(response.ok()).toBe(true);
  expect(response.headers()["content-type"]).toContain("application/protobuf");
  const campaignList = Protobuf.CampaignListResponse.deserializeBinary(new Uint8Array(await response.body())).toObject();
  const campaigns = campaignList.itemsList;
  expect(campaigns.map(campaign => campaign.length)).toEqual([16]);

  const configResponse = await page.request.get("/api/v1/config", { headers: { Accept: "application/protobuf" } });
  expect(configResponse.ok()).toBe(true);
  expect(configResponse.headers()["content-type"]).toContain("application/protobuf");
  const config = Protobuf.ConfigurationResponse.deserializeBinary(new Uint8Array(await configResponse.body())).toObject();
  expect(Number(config.maxLeaseDurationMs)).toBeGreaterThan(0);

  const leaseRequests = [];
  const submittedAssignments = [];
  page.on("request", request => {
    const leaseRoute = request.url().match(/\/api\/v1\/campaigns\/([^/]+)\/leases$/);
    if (request.method() === "POST" && leaseRoute) {
      leaseRequests.push({ campaignId: decodeURIComponent(leaseRoute[1]) });
    }
    if (request.method() === "POST" && /\/api\/v1\/campaigns\/[^/]+\/results:batch$/.test(request.url())) {
      submittedAssignments.push(...decodeBatchSubmission(request).map(item => item.assignment));
    }
  });
  await page.goto("/");
  const [campaign] = campaigns;
  await setRangeCount(page, 1);
  await startRun(page);
  await expect(page.locator("#solve-output")).toContainText(`Received: ${CANDIDATE_RANGE_SIZE}`, { timeout: 30_000 });
  await expect(page.locator("#solve-output")).toContainText("Completed locally:");
  const runId = await page.evaluate(() => JSON.parse(localStorage.getItem("p18-browser-solve-run-v3")).runId);
  const status = await readRunStatus(page);
  expect(JSON.parse(await page.evaluate(() => localStorage.getItem("p18-browser-solve-run-v3"))).campaignId).toBe(campaign.campaignId);
  expect(status.submittedCandidates).toBe(CANDIDATE_RANGE_SIZE.toString());
  expect(status.outstandingLeases).toHaveLength(0);
  expect(pageItems(status.receipts).length).toBeLessThanOrEqual(1);
  expect(pageItems(status.receipts).every(receipt => receipt.validation === "pending")).toBe(true);
  expect(new Set(leaseRequests.map(request => request.campaignId))).toEqual(new Set(submittedAssignments.map(assignment => assignment.campaignId)));
  expect(leaseRequests).toHaveLength(1);
  expect(submittedAssignments.map(assignment => assignment.prefix)).toHaveLength(1);
  expect(submittedAssignments[0].prefix).toMatch(/^[0-9a-f]{7}$/);
});

test("run type settings save and restore for manual, count, duration, and deadline modes", async ({ page }) => {
  await page.goto("/run-configuration");
  await page.locator('input[name="run-type"][value="manual"]').check();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("p18-run-configuration-v1"))?.mode)).toBe("manual");

  await page.locator('input[name="run-type"][value="count"]').check();
  await page.locator("#solve-count").fill("11");
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("p18-run-configuration-v1"))?.count)).toBe("11");
  await page.reload();
  await expect(page.locator('input[name="run-type"][value="count"]')).toBeChecked();
  await expect(page.locator("#solve-count")).toHaveValue("11");

  await page.locator('input[name="run-type"][value="duration"]').check();
  await page.locator("#solve-duration").fill("1");
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("p18-run-configuration-v1"))?.durationValue)).toBe("1");
  await page.reload();
  await expect(page.locator('input[name="run-type"][value="duration"]')).toBeChecked();
  await expect(page.locator("#solve-duration")).toHaveValue("1");

  await page.locator('input[name="run-type"][value="count"]').check();
  await page.locator("#solve-until-condition").selectOption("deadline");
  await page.locator("#solve-deadline-date").fill("2030-12-06");
  await page.locator("#solve-deadline-time").fill("06:00");
  await page.locator("#solve-time-zone").fill("Australia/Sydney");
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("p18-run-configuration-v1"))?.mode)).toBe("deadline");
  await page.reload();
  await expect(page.locator('input[name="run-type"][value="count"]')).toBeChecked();
  await expect(page.locator("#solve-until-condition")).toHaveValue("deadline");
  await expect(page.locator("#solve-deadline-date")).toHaveValue("2030-12-06");
});

test("expired duration stays undispatched after pause and hidden-tab return", async ({ page }) => {
  await page.clock.install();
  await signInDevelopmentAccount(page);
  let leaseCount = 0;
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/v1\/campaigns\/[^/]+\/leases$/.test(request.url())) leaseCount++;
  });
  await page.route("**/evaluator-worker.js", route => route.fulfill({
    contentType: "text/javascript",
    body: `self.onmessage = ({data}) => {
      if (data.type === "solve-unit") self.postMessage({type: "solve-progress", completed: "0", total: "1"});
      if (data.type === "cancel") self.postMessage({type: "solve-cancelled", poolProtocolVersion: 1, chunkId: 0});
    };`,
  }));
  await page.goto("/");
  await configureRunType(page, "duration", async () => {
    await page.locator("#solve-duration").fill("1");
    await page.locator("#solve-allowance").evaluate(element => {
      element.value = "1";
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
  });
  await startRun(page);
  await expect(page.locator("#solve-output")).toContainText("Evaluating 0 / 1");
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.locator("#solve-output")).toContainText(/paused/i, { timeout: 10_000 });
  await page.clock.fastForward(60_001);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.locator("#resume-solve")).toBeDisabled();
  await page.waitForTimeout(100);
  expect(leaseCount).toBe(1);
});

test("deadline preview resolves an explicit IANA local time and fold offset", async ({ page }) => {
  await page.goto("/run-configuration");
  await page.locator('input[name="run-type"][value="count"]').check();
  await page.locator("#solve-until-condition").selectOption("deadline");
  await page.locator("#solve-deadline-date").fill("2027-12-06");
  await page.locator("#solve-deadline-time").fill("06:00");
  await page.locator("#solve-time-zone").fill("Australia/Sydney");
  await expect(page.locator("#solve-deadline-preview")).toContainText("UTC: 2027-12-05T19:00:00.000Z");
  await page.locator("#solve-deadline-date").fill("2027-04-04");
  await page.locator("#solve-deadline-time").fill("02:30");
  await expect(page.locator("#solve-offset-label")).toBeVisible();
  await page.locator("#solve-offset").selectOption("600");
  await expect(page.locator("#solve-deadline-preview")).toContainText("UTC: 2027-04-03T16:30:00.000Z");
});

test("deadline run keeps its resolved UTC instant across timezone changes and reload", async ({ page }) => {
  await mockAssignedSolveWorker(page);
  await signInDevelopmentAccount(page);
  await configureRunType(page, "deadline", async () => {
    await page.locator("#solve-deadline-date").fill("2027-12-06");
    await page.locator("#solve-deadline-time").fill("06:00");
    await page.locator("#solve-time-zone").fill("Australia/Sydney");
    await page.locator("#solve-allowance").evaluate(element => {
      element.value = "1";
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
  });
  await startRun(page);
  await expect(page.locator("#solve-output")).toContainText("Client stop time (UTC): 2027-12-05T19:00:00.000Z");
  const savedExpiry = await page.evaluate(() => JSON.parse(localStorage.getItem("p18-browser-solve-run-v3")).expiresAt);
  const runId = await page.evaluate(() => JSON.parse(localStorage.getItem("p18-browser-solve-run-v3")).runId);
  expect(savedExpiry).toBe("2027-12-05T19:00:00.000Z");
  await page.goto("/run-configuration");
  await page.locator("#solve-time-zone").fill("America/Los_Angeles");
  await expect(page.locator("#solve-deadline-preview")).toContainText("America/Los_Angeles");
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("p18-browser-solve-run-v3")).expiresAt)).toBe(savedExpiry);
  await page.goto("/live-run");
  expect(await readRunStatus(page)
    .then(() => savedExpiry)).toBe(savedExpiry);
  await page.goto("/run-configuration");
  await page.reload();
  await expect(page.locator("#solve-time-zone")).toHaveValue("America/Los_Angeles");
});

test("stopping before the worker finishes never submits a partial candidate range", async ({ page }) => {
  await mockAssignedSolveWorker(page, { delayMs: 400 });
  await signInDevelopmentAccount(page);
  let resultSubmissions = 0;
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/v1\/campaigns\/[^/]+\/results:batch$/.test(request.url())) resultSubmissions++;
  });
  await page.goto("/");
  await setRangeCount(page, "1");
  await startRun(page);
  await expect(page.locator("#stop-solve")).toBeEnabled();
  await page.locator("#stop-solve").click();
  await expect(page.locator("#solve-output")).toContainText(/stopped/i, { timeout: 10_000 });
  expect(resultSubmissions).toBe(0);
});

test("assigned-unit WebGPU matches WASM on ties, tiny ranges, and uint32 edges @webgpu", async ({ page }) => {
  await page.goto("/");
  const hasAdapter = await page.evaluate(async () => Boolean(await navigator.gpu?.requestAdapter()));
  test.skip(!hasAdapter, "Playwright Chromium did not expose a WebGPU adapter");
  // A short program followed by zeros is the same program at length 16.
  const padded = (program, length) => program << BigInt(4 * (16 - length));
  const winner = 16_045_690_916_696_761_880n;
  const cases = [
    { start: winner, end: winner + 1n, best: "178" },
    { start: winner - 1n, end: winner + 2n, best: "178" },
    { start: padded(8n, 1), end: padded(8n, 1) + 1n },
    // A program that loops for longer than the old shader's eight-step limit.
    { start: padded(0x8097_54f4n, 8), end: padded(0x8097_54f4n, 8) + 2n },
    // The low word of the ID wraps, on its own and inside a range.
    { start: 0xdead_bee1_ffff_ffffn, end: 0xdead_bee2_0000_0000n },
    { start: 0xdead_bee1_ffff_ff00n, end: 0xdead_bee2_0000_0100n },
    // A prefix that is a whole program, so every one of 5,000 suffixes ties.
    { start: 0x488d_2f00_0000_0000n, end: 0x488d_2f00_0000_1388n },
    // Three million ties at one length, in several batches. Only 1,000 are listed.
    { start: 0x18ae_41f0_0000_0000n, end: 0x18ae_41f0_0030_0000n, best: "172", ties: "2949120" },
    // Prefixes with and without programs that can never print, and a short
    // program that is recorded despite its low score.
    { start: 0x3e1f_5a90_0000_0000n, end: 0x3e1f_5a90_0010_0000n },
    { start: 0x1234_5678_0000_0000n, end: 0x1234_5678_0010_0000n },
    { start: 0xdead_bee0_0000_0000n, end: 0xdead_bee0_0010_0000n },
    { start: 0x8100_0000_0000_0000n, end: 0x8100_0000_0010_0000n },
    // 300 tied one-character programs across a tile boundary.
    { start: 0x8000_0000_0000_0001n, end: 0x8000_0000_0000_012dn },
  ];
  for (const { start, end, best, ties } of cases) {
    const assignment = syntheticAssignment(16, start, end);
    const cpu = await evaluateAssignedUnit(page, assignment, "cpu", "high");
    const gpu = await evaluateAssignedUnit(page, assignment, "gpu", "high");
    expect(gpu.backendUsed).toBe("webgpu");
    expect(gpu.result).toEqual(cpu.result);
    if (best) expect(gpu.result.winnersByLength["16"].bestScore).toBe(best);
    if (ties) expect(gpu.result.winnersByLength["16"]).toMatchObject({ tiedPrograms: ties });
  }
});

test("assigned-unit WebGPU searches length-16 prefix ranges with wide candidate IDs @webgpu", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/");
  const cases = [
    // Contains [OUTPUT, HALT] at the 64-bit domain start and exercises the
    // full length-16 decode while the candidate IDs stay above 2^63.
    { start: 0x8000_0000_0000_0000n, end: 0x8000_0000_0000_0008n },
    // Crosses the low-word carry boundary within the same seven-nibble prefix.
    { start: 0x8000_0000_ffff_fffen, end: 0x8000_0001_0000_0006n },
    // This exact seven-nibble prefix plus nine-nibble suffix candidate takes
    // multiple machine steps and exercises exact GPU cycle detection.
    { start: 0x7777_7777_8000_0000n, end: 0x7777_7777_8000_0001n,
      intensity: "low" },
    // Crosses the 256-lane tile boundary and checks stable compaction of tied
    // best programs mixed with pruned programs in a partial second tile.
    { start: 0x8000_0000_0000_0000n, end: 0x8000_0000_0000_0104n, batchSize: 1024 },
    // Two full tiles plus a partial tile containing only static-prune records.
    { start: 0x1000_0000_0000_0000n, end: 0x1000_0000_0000_0101n, batchSize: 1024 },
    // Exercises the inclusive final candidate and exclusive endpoint 2^64.
    { start: (1n << 64n) - 4n, end: 1n << 64n },
  ];
  for (const { start, end, intensity, batchSize } of cases) {
    const assignment = syntheticAssignment(16, start, end);
    const selectedIntensity = intensity ?? "high";
    const cpu = await evaluateAssignedUnit(page, assignment, "cpu", selectedIntensity);
    const gpu = await evaluateAssignedUnit(page, assignment, "gpu", selectedIntensity, undefined, batchSize);
    expect(gpu.backendUsed).toBe("webgpu");
    expect(gpu.result).toEqual(cpu.result);
    expect(gpu.gpuFallbackCandidates).toBe(0);
    expect(gpu.wasmFallbackMs).toBe(0);
    expect(gpu.gpuCandidates).toBe(Number(end - start));
  }
});

test("length-16 WebGPU full lane-mapped batches preserve candidate IDs and match WASM @webgpu", async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto("/");
  const hasAdapter = await page.evaluate(async () => Boolean(await navigator.gpu?.requestAdapter()));
  test.skip(!hasAdapter, "Playwright Chromium did not expose a WebGPU adapter");
  // The first batch is exactly 2^20 and activates the lane permutation. The
  // final 257 candidates exercise ordinary indexing in the partial next batch.
  // This was a length-16 winner in the recorded exhaustive-prefix benchmark.
  // Putting it first makes the full-batch check verify stable candidate IDs,
  // not just aggregate outcome counts.
  const winnerId = 16_045_690_916_696_761_880n;
  const count = 1_048_833;
  expect(winnerId >> 36n).toBe(0xdeadbeen);
  const winnerAssignment = syntheticAssignment(16, winnerId, winnerId + 1n);
  const cpuWinner = await evaluateAssignedUnit(page, winnerAssignment, "cpu", "high");
  const start = winnerId;
  const assignment = syntheticAssignment(16, start, start + BigInt(count));
  const gpu = await evaluateAssignedUnit(page, assignment, "gpu", "high");
  expect(gpu.backendUsed).toBe("webgpu");
  expect(gpu.gpuFallbackCandidates).toBe(0);
  expect(gpu.wasmFallbackMs).toBe(0);
  expect(gpu.gpuCandidates).toBe(count);
  expect(Object.values(gpu.result.outcomes).reduce((sum, value) => sum + BigInt(value), 0n)).toBe(BigInt(count));
  expect(gpu.result.winnersByLength["16"].bestScore).toBe("178");
  expect(gpu.result.winnersByLength["16"].winners).toContainEqual({ id: winnerId.toString() });
  expect(cpuWinner.result.winnersByLength["16"].bestScore).toBe("178");
  expect(cpuWinner.result.winnersByLength["16"].winners).toContainEqual({ id: winnerId.toString() });
  const reportedWinners = Object.values(gpu.result.winnersByLength)
    .flatMap(row => row.winners.map(winner => BigInt(winner.id)));
  expect(reportedWinners.every(id => id >= start && id < start + BigInt(count))).toBe(true);
  expect(reportedWinners).toEqual([...reportedWinners].sort((left, right) => left < right ? -1 : left > right ? 1 : 0));
});

test("length-16 WebGPU searches a seven-nibble prefix's nine-nibble suffix without WASM completion @webgpu", async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto("/");
  const hasAdapter = await page.evaluate(async () => Boolean(await navigator.gpu?.requestAdapter()));
  test.skip(!hasAdapter, "Playwright Chromium did not expose a WebGPU adapter");
  // A multi-batch interval verifies progress during exact GPU cycle detection.
  // Prefix is exactly 0x80d2000 (seven nibbles); the interval stays inside its
  // 2^36-candidate suffix and contains programs with a fixed-point cycle.
  const start = 0x80d2_0000_0000_0000n;
  expect(start >> 36n).toBe(0x80d2000n);
  const candidateCount = 1_048_576n;
  const assignment = syntheticAssignment(16, start, start + candidateCount);
  const result = await evaluateAssignedUnit(page, assignment, "gpu", "low", 10, 1024);
  expect(result.backendUsed).toBe("webgpu");
  expect(result.gpuFallbackCandidates).toBe(0);
  expect(result.wasmFallbackMs).toBe(0);
  expect(result.gpuCandidates).toBe(Number(candidateCount));
  expect(result.result.outcomes).toEqual({ halted: "0", cycled: candidateCount.toString(), pruned: "0", errors: "0" });
  expect(result.progressMessages.some(message => message.heartbeat && message.phase === "webgpu-batch" &&
    BigInt(message.completed) > 0n && BigInt(message.completed) < BigInt(message.total) &&
    message.gpuFallbackCandidates === 0), JSON.stringify(result.progressMessages.slice(0, 5))).toBe(true);
});

// 2^20-program blocks: the first is searched both ways, the rest as a tree.
const GPU_BLOCK = 1n << 20n;

test("WebGPU neighbour search matches WASM across partial blocks, boundaries and ties @webgpu", async ({ page }) => {
  test.setTimeout(240_000);
  await page.goto("/");
  const hasAdapter = await page.evaluate(async () => Boolean(await navigator.gpu?.requestAdapter()));
  test.skip(!hasAdapter, "Playwright Chromium did not expose a WebGPU adapter");
  const cases = [
    // Part of a block at both ends.
    { start: 0xdead_bee1_2340_0000n - 777n, end: 0xdead_bee1_2340_0000n + 9n * GPU_BLOCK + 12345n, whole: 8n },
    // The low word of the ID wraps part-way through a group.
    { start: 0xc585_928c_ffa0_0000n, end: 0xc585_928d_0080_0000n, whole: 13n },
    // Prefixes ending in zero, whose first program is a shorter one that loops or halts.
    { start: 0xac4d_fb00_0000_0000n, end: 0xac4d_fb00_0000_0000n + 8n * GPU_BLOCK, whole: 7n },
    { start: 0x9b38_e100_0000_0000n, end: 0x9b38_e100_0000_0000n + 8n * GPU_BLOCK, whole: 7n },
    // Sixteen million ties, and programs that can never print.
    { start: 0x18ae_41f0_0000_0000n, end: 0x18ae_41f0_0000_0000n + 16n * GPU_BLOCK, whole: 15n },
    { start: 0x1234_5679_0000_0000n, end: 0x1234_5679_0000_0000n + 6n * GPU_BLOCK, whole: 5n },
    // Jobs that never grow past one block.
    { start: 0xdead_bee1_2340_0000n, end: 0xdead_bee1_2340_0000n + 6n * GPU_BLOCK, whole: 5n,
      gpuOptions: { neighbourJobTargetMs: 0 } },
  ];
  for (const { start, end, whole, gpuOptions } of cases) {
    const assignment = syntheticAssignment(16, start, end);
    const cpu = await evaluateAssignedUnit(page, assignment, "cpu", "high");
    const gpu = await evaluateAssignedUnit(page, assignment, "gpu", "high", undefined, undefined, gpuOptions);
    expect(gpu.result).toEqual(cpu.result);
    expect(gpu.gpuNeighbourProblem).toBeNull();
    expect(gpu.gpuCandidates).toBe(Number(end - start));
    expect(gpu.gpuNeighbourCandidates).toBe(Number(whole * GPU_BLOCK));
  }
});

test("WebGPU neighbour search splits groups that overflow its queues @webgpu", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/");
  const hasAdapter = await page.evaluate(async () => Boolean(await navigator.gpu?.requestAdapter()));
  test.skip(!hasAdapter, "Playwright Chromium did not expose a WebGPU adapter");
  // A slow place that overflows the full queues when 16 blocks share them.
  const start = 16_660_640_354_326_806_528n, end = start + 33n * GPU_BLOCK;
  const assignment = syntheticAssignment(16, start, end);
  const older = await evaluateAssignedUnit(page, assignment, "gpu", "high", undefined, undefined, { searchNeighbours: false });
  // A generous target lets jobs reach their full size on any GPU.
  const newer = await evaluateAssignedUnit(page, assignment, "gpu", "high", undefined, undefined, { neighbourJobTargetMs: 10_000 });
  expect(older.gpuNeighbourCandidates).toBe(0);
  expect(newer.gpuNeighbourProblem).toBeNull();
  expect(newer.result).toEqual(older.result);
  const splits = await page.evaluate(async first => {
    const { createNeighbourSearch } = await import("/neighbour-gpu-search.js");
    const device = await (await navigator.gpu.requestAdapter()).requestDevice();
    const code = await (await fetch("/solver-search-neighbours.wgsl")).text();
    const search = async (queueSizes, blocks) => {
      const made = await createNeighbourSearch(device, code, { queueSizes });
      const { groups: [group] } = await made.search([{ first: BigInt(first), blocks }]);
      made.destroy();
      return { splits: group.splits, totals: [...group.outcomes, ...group.bestByLength] };
    };
    const pending = 1 << 20;
    const small = await search([{ groupBlocks: 4, forks: 1 << 16, pending }], 4);
    const large = await search(undefined, 4);
    // Asking for far too much memory falls back to the next size.
    const fallback = await search([{ groupBlocks: 4, forks: 1 << 16, pending: 2 ** 40 }, { groupBlocks: 1, forks: 1 << 16, pending }], 1);
    device.destroy();
    return { small, large, fallback };
  }, start.toString());
  expect(splits.small.splits).toBeGreaterThan(0);
  expect(splits.large.splits).toBe(0);
  expect(splits.small.totals).toEqual(splits.large.totals);
  expect(splits.fallback.totals.slice(0, 4).reduce((sum, count) => sum + count, 0)).toBe(2 ** 20);
});

test("WebGPU runs use the older search when the neighbour search is missing or wrong, and stop when cancelled @webgpu", async ({ page }) => {
  test.setTimeout(120_000);
  const shader = "**/solver-search-neighbours.wgsl";
  await page.goto("/");
  const hasAdapter = await page.evaluate(async () => Boolean(await navigator.gpu?.requestAdapter()));
  test.skip(!hasAdapter, "Playwright Chromium did not expose a WebGPU adapter");
  const start = 0xdead_bee1_2340_0000n, assignment = syntheticAssignment(16, start, start + 6n * GPU_BLOCK);
  const good = await evaluateAssignedUnit(page, assignment, "gpu", "high");
  expect(good.gpuNeighbourProblem).toBeNull();
  const source = await (await page.request.get("/solver-search-neighbours.wgsl")).text();
  const breakages = [
    { status: 404, body: "", problem: "404" },
    { body: source.replace("fn wave(", "fn wave(("), problem: "compilation" },
    // Swaps two instructions, as a faulty driver might.
    { body: source.replaceAll("select(2u, 1u, x < 10u)", "select(1u, 2u, x < 10u)"), problem: "different totals" },
  ];
  for (const { status = 200, body, problem } of breakages) {
    expect(body).not.toBe(source);
    await page.route(shader, route => route.fulfill({ status, contentType: "text/plain", body }));
    const result = await evaluateAssignedUnit(page, assignment, "gpu", "high");
    expect(result.gpuNeighbourProblem).toContain(problem);
    expect(result.gpuNeighbourCandidates).toBe(0);
    expect(result.result).toEqual(good.result);
    await page.unroute(shader);
  }
  // A score too high for the search's 14 bits is left to the older search. This winner of
  // 178 is in the fourth block, so the limit is passed part-way through.
  const winner = 16_045_690_916_696_761_880n, first = (winner / GPU_BLOCK - 3n) * GPU_BLOCK;
  const high = syntheticAssignment(16, first, first + 6n * GPU_BLOCK);
  const limited = await evaluateAssignedUnit(page, high, "gpu", "high", undefined, undefined,
    { neighbourScoreLimit: 178, neighbourJobTargetMs: 0 });
  expect(limited.gpuNeighbourProblem).toContain("too high");
  expect(limited.gpuNeighbourCandidates).toBe(Number(2n * GPU_BLOCK));
  expect(limited.result.winnersByLength["16"].bestScore).toBe("178");
  expect(limited.result).toEqual((await evaluateAssignedUnit(page, high, "cpu", "high")).result);
  const type = await page.evaluate(assignment => new Promise(resolve => {
    const worker = new Worker("/evaluator-worker.js", { type: "module" });
    let sent = false;
    worker.onmessage = ({ data }) => {
      if (data.type !== "solve-progress") { worker.terminate(); resolve(data.type); }
      else if (!sent && data.gpuNeighbourCandidates > 0) { sent = true; worker.postMessage({ type: "cancel" }); }
    };
    worker.postMessage({ type: "solve-unit", assignment, backend: "gpu", intensity: "high", remainingMs: null, deadlineEpochMs: null });
  }), syntheticAssignment(16, 0xdead_bee0_0000_0000n, 0xdead_bef0_0000_0000n));
  expect(type).toBe("solve-cancelled");
});

test("account controls require sign-in before participation", async ({ page }) => {
  await page.route("**/api/v1/account/session", route => fulfillAccountSession(route, false));
  await page.goto("/");
  await expect(page.locator("#solve-unit")).toBeDisabled();
  await expect(page.locator("#run-launch .setup-footer")).toContainText("Sign in before starting.");
  await page.goto("/login");
  await expect(page.locator('form[action="/api/account/google/start"]')).toHaveAttribute("method", "post");
  await expect(page.locator('form[action="/api/account/github/start"]')).toHaveAttribute("method", "post");
});

test("authenticated account controls allow sign-out", async ({ page }) => {
  let authenticated = true;
  let logoutRequest;
  await page.route("**/api/v1/account/session", route => fulfillAccountSession(route, authenticated));
  await page.route("**/api/v1/account/logout", async route => {
    logoutRequest = { method: route.request().method(), body: route.request().postDataBuffer()?.length ?? 0 };
    authenticated = false;
    await route.fulfill({ status: 204, body: "" });
  });
  await page.goto("/account");
  await expect(page.locator("#account-status")).toHaveText("Your account is signed in. Individual search stats are not available yet.");
  await expect(page.locator("#account-sign-in")).toBeHidden();
  await page.locator(".account-menu-trigger").click();
  await page.locator(".contributor-menu-signout").click();
  await expect(page.locator('header a[href="/login"]')).toBeVisible();
  await expect(page.locator(".contributor-menu-signout")).toBeHidden();
  expect(logoutRequest).toEqual({ method: "POST", body: 0 });
});

test("public contribution snapshot renders exact ledger units and aliases as text", async ({ page }) => {
  await page.route("**/api/v1/account/session", route => fulfillAccountSession(route, false));
  await page.route(/\/api\/v1\/leaderboard\/contributions\?limit=20$/, route => route.fulfill(contributionLeaderboardFixture()));
  await page.goto("/leaderboard");
  await expect(page.locator("#credits-status")).toHaveText("Current public contribution snapshot.");
  await expect(page.locator("#credits-table tbody td")).toHaveText([
    "1", "<volunteer>", "—", "—", "9007199254740995", "9",
  ]);
  await expect(page.locator("#credits-table tbody td").nth(1)).toHaveText("<volunteer>");
  await expect(page.locator("#credits-heading")).toHaveText("Volunteer leaderboard");
});

test("public contribution snapshot shows a clear empty state before first refresh", async ({ page }) => {
  await page.route("**/api/v1/account/session", route => fulfillAccountSession(route, false));
  await page.route("**/api/v1/leaderboard/contributions**", route => route.fulfill({ status: 200,
    contentType: "application/protobuf", body: Buffer.from(new Protobuf.ContributionLeaderboardResponse().serializeBinary()) }));
  await page.goto("/leaderboard");
  await expect(page.locator("#credits-status")).toHaveText("No public contribution snapshot is available yet.");
  await expect(page.locator("#credits-table")).toBeHidden();
  await expect(page.locator("#credits-section")).toContainText("accepted contributions");
});
