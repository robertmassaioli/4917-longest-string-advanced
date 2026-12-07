import { expect, test } from "@playwright/test";

async function openDiagnostics(page) {
  await page.locator(".diagnostic-lab > summary").click();
}

async function evaluate(page, { length, id, backend }) {
  await page.goto("/");
  await openDiagnostics(page);
  await page.locator("#length").fill(String(length));
  await page.locator("#id").fill(id);
  await page.locator("#backend").selectOption(backend);
  await page.locator("#start").click();
  await expect(page.locator("#output")).toContainText('"outcome"', { timeout: 20_000 });
  return JSON.parse(await page.locator("#output").textContent());
}

async function evaluateAssignedUnit(page, assignment, backend, intensity = "balanced") {
  return page.evaluate(({ assignment, backend, intensity }) => new Promise((resolve, reject) => {
    const worker = new Worker(new URL("/evaluator-worker.js", location.href), { type: "module" });
    const timeout = setTimeout(() => { worker.terminate(); reject(new Error("assigned-unit worker timed out")); }, 45_000);
    worker.onmessage = ({ data }) => {
      if (data.type === "solve-result") {
        clearTimeout(timeout); worker.terminate(); resolve(data);
      } else if (data.type === "error") {
        clearTimeout(timeout); worker.terminate(); reject(new Error(data.message));
      } else if (data.type === "solve-cancelled" || data.type === "solve-time-expired") {
        clearTimeout(timeout); worker.terminate(); reject(new Error(data.type));
      }
    };
    worker.onerror = event => { clearTimeout(timeout); worker.terminate(); reject(new Error(event.message)); };
    worker.postMessage({ type: "solve-unit", assignment, backend, intensity,
      remainingMs: null, deadlineEpochMs: null });
  }), { assignment, backend, intensity });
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
      worker.postMessage({ type: "evaluate", backend: "cpu", id, length: fixture.program.length, cpuBudget: 100_000 });
    };
    sendNext();
  }), fixtures);
}

async function searchRange(page, length, backend) {
  await page.goto("/");
  return page.evaluate(({ length, backend }) => new Promise((resolve, reject) => {
    const worker = new Worker(new URL("/evaluator-worker.js", location.href), { type: "module" });
    const timeout = setTimeout(() => { worker.terminate(); reject(new Error(`${backend} length-${length} search timed out`)); }, 120_000);
    worker.onmessage = ({ data }) => {
      if (data.type === "search-result") {
        clearTimeout(timeout); worker.terminate(); resolve(data.result);
      } else if (data.type === "error") {
        clearTimeout(timeout); worker.terminate(); reject(new Error(data.message));
      }
    };
    worker.onerror = event => { clearTimeout(timeout); worker.terminate(); reject(new Error(event.message)); };
    worker.postMessage({ type: "search", backend, length, chunkSize: 8192 });
  }), { length, backend });
}

const nativeSearchGoldens = [
  // Exact totals from c-impl/tests/test_search_aggregate.cpp and the native CLI.
  { length: 1, searchSpaceSize: "16", skippedZeroLeadingIds: 1, candidateIdsVisited: 15, staticallyPruned: 12, halted: 3, cycled: 0,
    errors: 0, bestOutputCharacters: "1", winnerCount: 1, firstWinnerProgram: [8] },
  { length: 2, searchSpaceSize: "256", skippedZeroLeadingIds: 16, candidateIdsVisited: 240, staticallyPruned: 156, halted: 84, cycled: 0,
    errors: 0, bestOutputCharacters: "2", winnerCount: 6, firstWinnerProgram: [8, 10] },
  { length: 3, searchSpaceSize: "4096", skippedZeroLeadingIds: 256, candidateIdsVisited: 3840, staticallyPruned: 2028, halted: 1704, cycled: 108,
    errors: 0, bestOutputCharacters: "3", winnerCount: 6, firstWinnerProgram: [8, 10, 8] },
  { length: 4, searchSpaceSize: "65536", skippedZeroLeadingIds: 4096, candidateIdsVisited: 61440, staticallyPruned: 26364, halted: 33328, cycled: 1748,
    errors: 0, bestOutputCharacters: "32", winnerCount: 24, firstWinnerProgram: [3, 8, 10, 15] },
];

function syntheticAssignment(length, startId, endId) {
  return {
    protocolVersion: "proposal18-wire-v1", kind: "assigned-interval", jobId: `test-job-${length}-${startId}`,
    campaignId: "demo-length-2", runId: `test-run-${length}-${startId}`, length,
    interval: { startId: String(startId), endId: String(endId) }, lease: { generation: "1" },
    evaluator: { semanticsRevision: "4917-machine-v1", buildId: "playwright-test" },
  };
}

function pageItems(page) {
  return Array.isArray(page) ? page : page?.items ?? [];
}

test("WASM CPU evaluates a halting output program in the worker", async ({ page }) => {
  const result = await evaluate(page, { length: 2, id: "143", backend: "cpu" });
  expect(result).toMatchObject({
    outcome: "halted",
    backend: "wasm",
    steps: "2",
    outputCharacters: "2",
  });
});

test("WASM CPU reports a complete-state cycle", async ({ page }) => {
  const result = await evaluate(page, { length: 2, id: "208", backend: "cpu" });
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

test("WASM exhaustive range totals match native C search goldens for lengths one through four", async ({ page }) => {
  for (const expected of nativeSearchGoldens) {
    const result = await searchRange(page, expected.length, "cpu");
    expect(result).toMatchObject({ backend: "wasm-cpu-packed-aggregate", ...expected });
  }
});

test("WASM CPU accepts length-seven and eight batches for sustained speed testing", async ({ page }) => {
  await page.goto("/");
  const progress = await page.evaluate(() => Promise.all([7, 8].map(length => new Promise((resolve, reject) => {
    const worker = new Worker(new URL("/evaluator-worker.js", location.href), { type: "module" });
    const timeout = setTimeout(() => { worker.terminate(); reject(new Error(`length-${length} batch did not start`)); }, 15_000);
    worker.onmessage = ({ data }) => {
      if (data.type === "search-progress") {
        clearTimeout(timeout);
        worker.postMessage({ type: "cancel" });
        worker.terminate();
        resolve(data);
      } else if (data.type === "error") {
        clearTimeout(timeout); worker.terminate(); reject(new Error(data.message));
      }
    };
    worker.onerror = event => { clearTimeout(timeout); worker.terminate(); reject(new Error(event.message)); };
    worker.postMessage({ type: "search", backend: "cpu", length, chunkSize: 256 });
  }))));
  expect(progress.map(({ total, processed, backend }) => ({ total, hasProgress: processed > 0, backend }))).toEqual([
    { total: 251_658_240, hasProgress: true, backend: "wasm-cpu-packed-aggregate" },
    { total: 4_026_531_840, hasProgress: true, backend: "wasm-cpu-packed-aggregate" },
  ]);
});

test("assigned CPU preserves every tied winner in a two-ID interval", async ({ page }) => {
  await page.goto("/");
  const assignment = syntheticAssignment(2, 128n, 130n);
  const cpu = await evaluateAssignedUnit(page, assignment, "cpu", "high");
  expect(cpu.result.outcomes).toEqual({ halted: "2", cycled: "0", pruned: "0", errors: "0" });
  expect(cpu.result.bestScore).toBe("1");
  expect(cpu.result.winners).toEqual([{ id: "128", score: "1" }, { id: "129", score: "1" }]);
});

test("invalid candidate IDs are rejected before a worker starts", async ({ page }) => {
  await page.goto("/");
  await openDiagnostics(page);
  await page.locator("#length").fill("1");
  await page.locator("#id").fill("16");
  await page.locator("#backend").selectOption("cpu");
  await page.locator("#start").click();
  await expect(page.locator("#output")).toHaveText("candidate ID is outside its declared length");
  await expect(page.locator("#cancel")).toBeDisabled();
});

test("volunteer page renders its visual baseline", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("h1")).toHaveText("Help search for the longest-running program.");
  await expect(page.locator("#solve-unit")).toBeEnabled();
  await expect(page.locator("#solve-length-label")).toBeVisible();
  await expect(page.locator("#solve-length")).toBeEnabled();
  await expect(page).toHaveScreenshot("volunteer-page.png");
});

test("local server serves the Solve configuration module", async ({ page }) => {
  await page.goto("/");
  const response = await page.request.get("/solve-config.js");
  expect(response.ok()).toBe(true);
  expect(response.headers()["content-type"]).toContain("javascript");
  expect(await response.text()).toContain("buildRunStopCondition");
});

test("browser search exhausts the length-one candidate IDs", async ({ page }) => {
  await page.goto("/");
  await openDiagnostics(page);
  await page.locator("#search-length").selectOption("1");
  await page.locator("#search").click();
  await expect(page.locator("#search-output")).toContainText('"schema": "4917-browser-search-v1"', { timeout: 20_000 });
  const result = JSON.parse(await page.locator("#search-output").textContent());
  expect(result).toMatchObject({
    length: 1,
    candidateIdsVisited: 15,
    staticallyPruned: 12,
    halted: 3,
    cycled: 0,
    errors: 0,
    bestOutputCharacters: "1",
    winnerCount: 1,
    firstWinnerProgram: [8],
  });
});

test("WASM batch search aggregates arbitrary unsigned candidate IDs", async ({ page }) => {
  await page.goto("/");
  const { values, rejectsZeroLeading } = await page.evaluate(async () => {
    const wasmUrl = new URL("/wasm/machine.js", location.href).href;
    const workerSource = `import createMachine from ${JSON.stringify(wasmUrl)};
      self.onmessage = async () => {
        const Module = await createMachine();
        const ids = new Uint32Array([0x80000020, 0x10000000, 0x80000000,
          0x80000000, 0xd0000000, 0xffffffff]);
        const inputPtr = Module._malloc(ids.byteLength);
        const outputPtr = Module._malloc(40);
        try {
          Module.HEAPU8.set(new Uint8Array(ids.buffer), inputPtr);
          if (!Module._i4917_search_ids(8, inputPtr, ids.length, outputPtr))
            throw new Error("batch search rejected valid IDs");
          const values = Array.from(new Uint32Array(Module.HEAPU8.buffer, outputPtr, 10));
          const invalidPtr = Module._malloc(4);
          try {
            new DataView(Module.HEAPU8.buffer).setUint32(invalidPtr, 0x0fffffff, true);
            const rejectsZeroLeading = !Module._i4917_search_ids(8, invalidPtr, 1, outputPtr);
            self.postMessage({ values, rejectsZeroLeading });
          } finally {
            Module._free(invalidPtr);
          }
        } catch (error) {
          self.postMessage({ error: String(error) });
        } finally {
          Module._free(inputPtr);
          Module._free(outputPtr);
        }
      };
    `;
    const workerUrl = URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }));
    const worker = new Worker(workerUrl, { type: "module" });
    try {
      return await new Promise((resolve, reject) => {
        worker.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(data);
        worker.onerror = (event) => reject(new Error(event.message));
        worker.postMessage({});
      });
    } finally {
      worker.terminate();
      URL.revokeObjectURL(workerUrl);
    }
  });
  expect(values).toEqual([6, 3, 3, 0, 0, 1, 0, 3, 0x80000000, 0]);
  expect(rejectsZeroLeading).toBe(true);
});

test("bounded WASM completion pool merges unsigned ID batches exactly", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { WasmCompletionPool, mergeWasmCompletion } = await import("/wasm-completion-pool.js");
    const pool = new WasmCompletionPool();
    const totals = { processed: 0, staticallyPruned: 0, halted: 0, cycled: 0, errors: 0,
      best: 1n, winners: 0, firstWinner: null };
    const batches = [
      new Uint32Array([0x80000020, 0x10000000]),
      new Uint32Array([0x80000000, 0x80000000]),
      new Uint32Array([0xd0000000, 0xffffffff]),
    ];
    try {
      const results = await Promise.all(batches.map((ids) => pool.submit(8, ids)));
      for (const { values } of results) mergeWasmCompletion(totals, values);
      const saturated = Array.from({ length: pool.maxOutstanding }, () =>
        pool.submit(8, new Uint32Array([0x80000000])));
      const overCapacityError = await pool.submit(8, new Uint32Array([0x80000000]))
        .then(() => null, (error) => error.message);
      await Promise.all(saturated);
      const interrupted = pool.submit(8, new Uint32Array([0x80000000]));
      pool.close(new Error("test cancellation"));
      const cancellationError = await interrupted.then(() => null, (error) => error.message);
      return { processed: totals.processed, staticallyPruned: totals.staticallyPruned,
        halted: totals.halted, cycled: totals.cycled, errors: totals.errors,
        best: totals.best.toString(), winners: totals.winners,
        firstWinner: totals.firstWinner, outstanding: pool.outstanding,
        maxOutstanding: pool.maxOutstanding, overCapacityError, cancellationError };
    } finally {
      pool.close();
    }
  });
  expect(result).toEqual({ processed: 6, staticallyPruned: 3, halted: 3, cycled: 0, errors: 0,
    best: "1", winners: 3, firstWinner: 0x80000000, outstanding: 0, maxOutstanding: 8,
    overCapacityError: "completion worker pool is at its bounded capacity",
    cancellationError: "test cancellation" });
});

test("automatic assigned-unit GPU failure discards the attempt and completes the whole unit on CPU", async ({ page }) => {
  await page.route("**/solver.wgsl", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: "this is intentionally invalid WGSL" });
  });
  await page.goto("/");
  await page.locator("#solve-count").fill("2");
  await page.locator("#solve-unit-size").fill("2");
  await page.locator("#solve-backend").selectOption("auto");
  await page.locator("#solve-unit").click();
  await expect(page.locator("#solve-output")).toContainText("Received: 2", { timeout: 30_000 });
  await expect(page.locator("#solve-backend-status")).toContainText("entire assigned unit was recomputed on CPU");
  const runId = await page.evaluate(() => JSON.parse(localStorage.getItem("p18-browser-solve-run-v3")).runId);
  const status = await page.evaluate(async id => (await fetch(`/api/runs/${encodeURIComponent(id)}`)).json(), runId);
  expect(pageItems(status.receipts)).toHaveLength(1);
  expect(status.submittedCandidates).toBe("2");
  expect(pageItems(status.evidence).every(item => item.assurance === "unselected")).toBe(true);
});

test("explicit GPU failure offers same-run CPU retry without a new assignment", async ({ page }) => {
  const leases = [];
  const submissions = [];
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/runs\/[^/]+\/lease$/.test(request.url())) leases.push(request.postDataJSON());
    if (request.method() === "POST" && /\/api\/runs\/[^/]+\/results$/.test(request.url())) submissions.push(request.postDataJSON());
  });
  await page.route("**/solver.wgsl", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: "this is intentionally invalid WGSL" });
  });
  await page.goto("/");
  await page.locator("#solve-count").fill("2");
  await page.locator("#solve-unit-size").fill("1");
  await page.locator("#solve-backend").selectOption("gpu");
  await page.locator("#solve-unit").click();
  await expect(page.locator("#solve-switch-cpu")).toBeVisible({ timeout: 10_000 });
  expect(leases).toHaveLength(1);
  expect(submissions).toHaveLength(0);
  const failedAssignment = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("p18-browser-solve-run-v3")).activeAssignment);

  await page.locator("#solve-switch-cpu").click();
  await page.locator("#solve-unit").click();
  await expect(page.locator("#solve-output")).toContainText("Received: 2", { timeout: 20_000 });
  expect(leases.length).toBeGreaterThanOrEqual(3);
  expect(leases[0].requestId).toBe(leases[1].requestId);
  expect(submissions).toHaveLength(2);
  expect(submissions[0].assignment.jobId).toBe(failedAssignment.jobId);
  expect(submissions[1].assignment.jobId).not.toBe(failedAssignment.jobId);
});

test("WASM CPU completes a 100-ID assigned unit with durable pending-validation receipt @webgpu", async ({ page }) => {
  await page.goto("/");
  const hasAdapter = await page.evaluate(async () => Boolean(await navigator.gpu?.requestAdapter()));
  test.skip(!hasAdapter, "Run the 100-ID CPU/GPU backend receipts in the GPU test configuration with its fresh database");
  await page.locator("#solve-count").fill("100");
  await page.locator("#solve-unit-size").fill("100");
  await page.locator("#solve-backend").selectOption("cpu");
  await page.locator("#solve-unit").click();
  await expect(page.locator("#solve-output")).toContainText("Received: 100", { timeout: 30_000 });
  const runId = await page.evaluate(() => JSON.parse(localStorage.getItem("p18-browser-solve-run-v3")).runId);
  const status = await page.evaluate(async id => (await fetch(`/api/runs/${encodeURIComponent(id)}`)).json(), runId);
  expect(pageItems(status.receipts)).toHaveLength(1);
  expect(pageItems(status.receipts)[0].validation).toBe("pending");
  expect(pageItems(status.evidence)[0].assurance).toBe("unselected");
}, { tag: "@webgpu" });

test("count mode clips tiny units to exactly 100 and reuses the same guest and run after reload", async ({ page }) => {
  const assignments = [];
  let guestSessions = 0;
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith("/api/guest-session")) guestSessions++;
    if (request.method() === "POST" && /\/api\/runs\/[^/]+\/results$/.test(request.url()))
      assignments.push(request.postDataJSON().assignment);
  });
  await page.goto("/");
  await page.locator("#solve-count").fill("100");
  await page.locator("#solve-unit-size").fill("7");
  await page.locator("#solve-backend").selectOption("auto");
  await page.locator("#solve-intensity").selectOption("high");
  await page.locator("#solve-unit").click();
  await expect(page.locator("#solve-output")).toContainText("Received: 100", { timeout: 30_000 });
  await expect(page.locator("#solve-output")).toContainText("completed");
  expect(assignments).toHaveLength(15);
  const total = assignments.reduce((sum, assignment) => {
    expect(assignment.length).toBe(2);
    const width = BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId);
    expect(width).toBeLessThanOrEqual(7n);
    return sum + width;
  }, 0n);
  expect(total).toBe(100n);
  expect(new Set(assignments.map(assignment => assignment.runId)).size).toBe(1);
  const runId = assignments[0].runId;
  expect(guestSessions).toBe(1);

  await page.reload();
  await expect(page.locator("#solve-output")).toContainText(`Run ${runId}`);
  await expect(page.locator("#solve-backend")).toHaveValue("auto");
  await expect(page.locator("#solve-intensity")).toHaveValue("high");
  const leaseCountBefore = assignments.length;
  await page.waitForTimeout(300);
  expect(assignments).toHaveLength(leaseCountBefore);
  expect(guestSessions).toBe(1);
  const status = await page.evaluate(async id => (await fetch(`/api/runs/${encodeURIComponent(id)}`)).json(), runId);
  expect(status.run.state).toBe("completed");
  expect(status.submittedCandidates).toBe("100");
  expect(pageItems(status.receipts)).toHaveLength(15);
  expect(pageItems(status.receipts).every(receipt => receipt.validation === "pending")).toBe(true);
  expect(pageItems(status.evidence).every(evidence => evidence.assurance === "unselected")).toBe(true);
});

test("an active assigned unit renews beyond its original lease and stops heartbeats after receipt", async ({ page }) => {
  await page.addInitScript(() => {
    const NativeWorker = window.Worker;
    window.Worker = class DelayedSolveWorker extends NativeWorker {
      postMessage(message, transfer) {
        if (message?.type === "solve-unit") {
          setTimeout(() => super.postMessage(message, transfer), 1_800);
          return;
        }
        super.postMessage(message, transfer);
      }
    };
  });
  let renewals = 0;
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/runs\/[^/]+\/renew$/.test(request.url())) renewals++;
  });
  await page.goto("/");
  await page.locator("#solve-count").fill("1");
  await page.locator("#solve-unit-size").fill("1");
  await page.locator("#solve-backend").selectOption("cpu");
  await page.locator("#solve-unit").click();
  await expect(page.locator("#solve-output")).toContainText("Received: 1", { timeout: 15_000 });
  expect(renewals).toBeGreaterThanOrEqual(2);
  const completedRenewalCount = renewals;
  await page.waitForTimeout(400);
  expect(renewals).toBe(completedRenewalCount);
  const runId = await page.evaluate(() => JSON.parse(localStorage.getItem("p18-browser-solve-run-v3")).runId);
  const status = await page.evaluate(async id => (await fetch(`/api/runs/${encodeURIComponent(id)}`)).json(), runId);
  expect(status.submittedCandidates).toBe("1");
  expect(pageItems(status.receipts)).toHaveLength(1);
});

test("a matching durable acknowledgement clears the one-item queue before the next lease", async ({ page }) => {
  const events = [];
  let queueAtSecondLease;
  let finishFirstResponse;
  let firstResponseReached;
  const firstResponseReady = new Promise(resolve => { firstResponseReached = resolve; });
  const releaseFirstResponse = new Promise(resolve => { finishFirstResponse = resolve; });
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/runs\/[^/]+\/lease$/.test(request.url())) events.push("lease");
  });
  await page.route("**/api/runs/*/lease", async route => {
    if (events.filter(event => event === "lease").length === 2) {
      queueAtSecondLease = await page.evaluate(async () => {
        const { getPendingUpload } = await import("/upload-queue.js");
        return getPendingUpload();
      });
    }
    await route.continue();
  });
  await page.route("**/api/runs/*/results", async route => {
    const response = await route.fetch();
    if (events.filter(event => event === "lease").length === 1) {
      firstResponseReached();
      await releaseFirstResponse;
    }
    await route.fulfill({ response });
  });
  await page.goto("/");
  await page.locator("#solve-count").fill("2");
  await page.locator("#solve-unit-size").fill("1");
  await page.locator("#solve-unit").click();
  await firstResponseReady;
  await expect(page.locator("#solve-upload-status")).toContainText("Uploading saved complete unit");
  expect(events.filter(event => event === "lease")).toHaveLength(1);
  const queuedBeforeAck = await page.evaluate(async () => {
    const { getPendingUpload } = await import("/upload-queue.js");
    return getPendingUpload();
  });
  expect(queuedBeforeAck).not.toBeNull();
  const queueLimits = await page.evaluate(async () => {
    const { getPendingUpload, putPendingUpload, MAX_UPLOAD_RECORD_BYTES } = await import("/upload-queue.js");
    const current = (await getPendingUpload()).payload;
    const oversized = { ...current, result: { ...current.result, padding: "x".repeat(MAX_UPLOAD_RECORD_BYTES) } };
    const sizeError = await putPendingUpload(oversized).then(() => null, error => error.message);
    const second = { ...current, submissionId: crypto.randomUUID(), contentHash: "a".repeat(64) };
    const fullError = await putPendingUpload(second).then(() => null, error => error.message);
    return { sizeError, fullError };
  });
  expect(queueLimits.sizeError).toContain("exceeds 1048576 bytes");
  expect(queueLimits.fullError).toContain("Upload queue is full");

  finishFirstResponse();
  await expect(page.locator("#solve-upload-status")).toContainText("durable server receipt", { timeout: 10_000 });
  // Two assigned units plus one final request that reports the allowance exhausted.
  await expect.poll(() => events.filter(event => event === "lease").length).toBe(3);
  expect(queueAtSecondLease).toBeNull();
  const queueAfterCompletion = await page.evaluate(async () => {
    const { getPendingUpload } = await import("/upload-queue.js");
    return getPendingUpload();
  });
  expect(queueAfterCompletion).toBeNull();
  const status = await page.evaluate(async () => {
    const saved = JSON.parse(localStorage.getItem("p18-browser-solve-run-v3"));
    return (await fetch(`/api/runs/${encodeURIComponent(saved.runId)}`)).json();
  });
  expect(status.submittedCandidates).toBe("2");
  expect(pageItems(status.receipts)).toHaveLength(2);
});

test("lost upload response retries the same durable receipt after reload without another lease", async ({ page }) => {
  const submissions = [];
  let leaseCount = 0;
  let firstAttempt = true;
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/runs\/[^/]+\/lease$/.test(request.url())) leaseCount++;
    if (request.method() === "POST" && /\/api\/runs\/[^/]+\/results$/.test(request.url())) submissions.push(request.postDataJSON());
  });
  await page.route("**/api/runs/*/results", async route => {
    if (firstAttempt) {
      firstAttempt = false;
      await route.fetch(); // The server commits receipt+outbox, then the browser loses the response.
      await route.abort();
    } else {
      await route.continue();
    }
  });
  await page.goto("/");
  await page.locator("#solve-count").fill("1");
  await page.locator("#solve-unit-size").fill("1");
  await page.locator("#solve-unit").click();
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
  const status = await page.evaluate(async id => (await fetch(`/api/runs/${encodeURIComponent(id)}`)).json(), submissions[0].assignment.runId);
  expect(pageItems(status.receipts)).toHaveLength(1);
  expect(status.submittedCandidates).toBe("1");
});

test("offline pending upload survives reload and reconnect without resuming computation", async ({ page }) => {
  let leaseCount = 0;
  let resultAttempts = 0;
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/runs\/[^/]+\/lease$/.test(request.url())) leaseCount++;
    if (request.method() === "POST" && /\/api\/runs\/[^/]+\/results$/.test(request.url())) resultAttempts++;
  });
  await page.route("**/api/runs/*/results", route => route.abort());
  await page.goto("/");
  await page.locator("#solve-count").fill("2");
  await page.locator("#solve-unit-size").fill("1");
  await page.locator("#solve-unit").click();
  await expect(page.locator("#solve-upload-status")).toContainText("Upload remains queued locally");
  expect(leaseCount).toBe(1);

  await page.reload();
  await expect(page.locator("#solve-upload-status")).toContainText("Upload remains queued locally");
  expect(leaseCount).toBe(1);
  await page.unroute("**/api/runs/*/results");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.locator("#solve-upload-status")).toContainText("durable server receipt", { timeout: 10_000 });
  expect(resultAttempts).toBeGreaterThanOrEqual(2);
  expect(leaseCount).toBe(1);
});

test("upload from a stopped and reassigned lease remains visible and uncredited", async ({ page }) => {
  let leaseCount = 0;
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/runs\/[^/]+\/lease$/.test(request.url())) leaseCount++;
  });
  await page.route("**/api/runs/*/results", route => route.abort());
  await page.goto("/");
  await page.locator("#solve-count").fill("1");
  await page.locator("#solve-unit-size").fill("1");
  await page.locator("#solve-unit").click();
  await expect(page.locator("#solve-upload-status")).toContainText("Upload remains queued locally");
  const queued = await page.evaluate(async () => {
    const { getPendingUpload } = await import("/upload-queue.js");
    return getPendingUpload();
  });
  expect(queued).not.toBeNull();
  await page.locator("#stop-solve").click();
  await expect(page.locator("#solve-output")).toContainText("stopped", { timeout: 10_000 });
  await page.unroute("**/api/runs/*/results");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.locator("#solve-upload-status")).toContainText("stale or rejected", { timeout: 10_000 });
  expect(leaseCount).toBe(1);
  const retained = await page.evaluate(async () => {
    const { getPendingUpload } = await import("/upload-queue.js");
    return getPendingUpload();
  });
  expect(retained.submissionId).toBe(queued.submissionId);
  const status = await page.evaluate(async id => (await fetch(`/api/runs/${encodeURIComponent(id)}`)).json(), queued.runId);
  expect(status.run.state).toBe("stopped");
  expect(pageItems(status.receipts)).toHaveLength(0);
  expect(status.submittedCandidates).toBe("0");
});

test("pause retains the current lease and prevents new work until explicit resume", async ({ page }) => {
  const leaseRequests = [];
  let releaseWasm;
  let wasmSeenResolve;
  const wasmSeen = new Promise(resolve => { wasmSeenResolve = resolve; });
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/runs\/[^/]+\/lease$/.test(request.url())) leaseRequests.push(request.postDataJSON());
  });
  await page.route("**/wasm/machine.js", async route => {
    const response = await route.fetch();
    wasmSeenResolve();
    await new Promise(resolve => { releaseWasm = resolve; });
    await route.fulfill({ response });
  });
  await page.goto("/");
  await page.locator("#solve-count").fill("4");
  await page.locator("#solve-unit-size").fill("1");
  await page.locator("#solve-unit").click();
  await wasmSeen;
  await page.locator("#pause-solve").click();
  releaseWasm();
  await expect(page.locator("#solve-output")).toContainText("paused", { timeout: 10_000 });
  expect(leaseRequests).toHaveLength(1);
  await expect(page.locator("#resume-solve")).toBeEnabled();
  const pausedStatus = await page.evaluate(async () => (await fetch("/api/runs/" +
    encodeURIComponent(JSON.parse(localStorage.getItem("p18-browser-solve-run-v3")).runId))).json());
  expect(pausedStatus.outstandingCandidates).toBe("1");
  await page.unroute("**/wasm/machine.js");
  await page.locator("#resume-solve").click();
  await expect(page.locator("#solve-output")).toContainText("Received: 4", { timeout: 15_000 });
  expect(new Set(leaseRequests.map(request => request.requestId)).size).toBe(5);
  expect(leaseRequests[0].requestId).toBe(leaseRequests[1].requestId);
});

test("stop cancels at an evaluator slice boundary, keeps full receipts, and blocks later dispatch", async ({ page }) => {
  const leaseRequests = [];
  let releaseResult;
  let resultSeenResolve;
  const resultSeen = new Promise(resolve => { resultSeenResolve = resolve; });
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/runs\/[^/]+\/lease$/.test(request.url())) leaseRequests.push(request.postDataJSON());
  });
  await page.route("**/api/runs/*/results", async route => {
    const response = await route.fetch();
    resultSeenResolve();
    await new Promise(resolve => { releaseResult = resolve; });
    await route.fulfill({ response });
  });
  await page.goto("/");
  await page.locator("#solve-count").fill("4");
  await page.locator("#solve-unit-size").fill("1");
  await page.locator("#solve-unit").click();
  await resultSeen;
  await page.locator("#stop-solve").click();
  releaseResult();
  await expect(page.locator("#solve-output")).toContainText("stopped", { timeout: 10_000 });
  expect(leaseRequests).toHaveLength(1);
  const status = await page.evaluate(async () => (await fetch("/api/runs/" +
    encodeURIComponent(JSON.parse(localStorage.getItem("p18-browser-solve-run-v3")).runId))).json());
  expect(status.run.state).toBe("stopped");
  expect(status.submittedCandidates).toBe("1");
  expect(status.outstandingCandidates).toBe("0");
});

test("hidden page pauses after the current unit and returning requires explicit resume", async ({ page }) => {
  const leaseRequests = [];
  let releaseWasm;
  let wasmSeenResolve;
  const wasmSeen = new Promise(resolve => { wasmSeenResolve = resolve; });
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/runs\/[^/]+\/lease$/.test(request.url())) leaseRequests.push(request.postDataJSON());
  });
  await page.route("**/wasm/machine.js", async route => {
    const response = await route.fetch();
    wasmSeenResolve();
    await new Promise(resolve => { releaseWasm = resolve; });
    await route.fulfill({ response });
  });
  await page.goto("/");
  await page.locator("#solve-count").fill("3");
  await page.locator("#solve-unit-size").fill("1");
  await page.locator("#solve-unit").click();
  await wasmSeen;
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  releaseWasm();
  await expect(page.locator("#solve-output")).toContainText("paused", { timeout: 10_000 });
  expect(leaseRequests).toHaveLength(1);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForTimeout(300);
  expect(leaseRequests).toHaveLength(1);
  await page.unroute("**/wasm/machine.js");
  await page.locator("#resume-solve").click();
  await expect(page.locator("#solve-output")).toContainText("Received: 3", { timeout: 15_000 });
  expect(new Set(leaseRequests.map(request => request.requestId)).size).toBe(4);
  expect(leaseRequests[0].requestId).toBe(leaseRequests[1].requestId);
});

test("duration expiry resolves the worker and dispatches no later lease", async ({ page }) => {
  await page.clock.install();
  let leaseCount = 0;
  let resultCount = 0;
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/runs\/[^/]+\/lease$/.test(request.url())) leaseCount++;
    if (request.method() === "POST" && /\/api\/runs\/[^/]+\/results$/.test(request.url())) resultCount++;
  });
  await page.route("**/evaluator-worker.js", route => route.fulfill({
    contentType: "text/javascript",
    body: `self.onmessage = ({data}) => { if (data.type === "solve-unit") self.postMessage({type: "solve-time-expired"}); };`,
  }));
  await page.goto("/");
  await page.locator("#solve-mode").selectOption("duration");
  await page.locator("#solve-duration").fill("1");
  await page.locator("#solve-unit-size").fill("1");
  await page.locator("#solve-unit").click();
  await expect(page.locator("#solve-output")).toContainText("paused", { timeout: 10_000 });
  expect(leaseCount).toBe(1);
  expect(resultCount).toBe(0);
  const runId = await page.evaluate(() => JSON.parse(localStorage.getItem("p18-browser-solve-run-v3")).runId);
  const status = await page.evaluate(async id => (await fetch(`/api/runs/${encodeURIComponent(id)}`)).json(), runId);
  expect(Date.parse(status.run.expiresAt) - Date.parse(status.run.createdAt)).toBe(60_000);
});

test("Solve exposes only advertised campaign lengths and adjusts allowance bounds", async ({ page }) => {
  await page.route("**/api/campaigns", route => route.fulfill({ json: { items: [
    { campaignId: "campaign-length-1", length: 1, evaluator: { semanticsRevision: "test", buildId: "test" } },
    { campaignId: "campaign-length-2", length: 2, evaluator: { semanticsRevision: "test", buildId: "test" } },
  ] } }));
  await page.goto("/");
  await expect(page.locator("#solve-length-label")).toBeVisible();
  await expect(page.locator("#solve-length option")).toHaveCount(2);
  await page.locator("#solve-length").selectOption("campaign-length-1");
  await expect(page.locator("#solve-allowance")).toHaveAttribute("max", "16");
  await page.locator("#solve-length").selectOption("campaign-length-2");
  await expect(page.locator("#solve-allowance")).toHaveAttribute("max", "256");
});

test("default local runtime runs real assigned searches for every demo length", async ({ page }) => {
  const response = await page.request.get("/api/campaigns");
  expect(response.ok()).toBe(true);
  const campaigns = (await response.json()).items;
  expect(campaigns.map(campaign => campaign.length).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);

  const leaseRequests = [];
  const submittedAssignments = [];
  page.on("request", request => {
    const leaseRoute = request.url().match(/\/api\/runs\/([^/]+)\/lease$/);
    if (request.method() === "POST" && leaseRoute) {
      leaseRequests.push({ runId: decodeURIComponent(leaseRoute[1]) });
    }
    if (request.method() === "POST" && /\/api\/runs\/[^/]+\/results$/.test(request.url())) {
      const payload = request.postDataJSON();
      submittedAssignments.push(payload.assignment);
    }
  });
  await page.goto("/");
  for (const campaign of [...campaigns].sort((a, b) => a.length - b.length)) {
    const allowance = campaign.length === 1 ? 16 : 100;
    await page.locator("#solve-length").selectOption(campaign.campaignId);
    await expect(page.locator("#solve-allowance")).toHaveAttribute("max", String(1 << (4 * campaign.length)));
    await page.locator("#solve-mode").selectOption("count");
    await page.locator("#solve-count").fill(String(allowance));
    await page.locator("#solve-unit-size").fill("100");
    await page.locator("#new-solve-run").click();
    await page.locator("#solve-unit").click();
    await expect(page.locator("#solve-output")).toContainText(`Received: ${allowance}`, { timeout: 30_000 });
    await expect(page.locator("#solve-output")).toContainText("completed");

    const runId = await page.evaluate(() => JSON.parse(localStorage.getItem("p18-browser-solve-run-v3")).runId);
    const status = await page.evaluate(async id => (await fetch(`/api/runs/${encodeURIComponent(id)}`)).json(), runId);
    expect(status.run.campaignId).toBe(campaign.campaignId);
    expect(status.run.allocatedCandidates).toBe(String(allowance));
    expect(status.submittedCandidates).toBe(String(allowance));
    expect(status.receipts.items).toHaveLength(1);
  }
  expect(new Set(leaseRequests.map(request => request.runId))).toEqual(new Set(submittedAssignments.map(assignment => assignment.runId)));
  expect(leaseRequests.length).toBeGreaterThanOrEqual(6);
  expect(submittedAssignments.map(assignment => assignment.length)).toEqual([1, 2, 3, 4, 5, 6]);
  expect(submittedAssignments.map(assignment => BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId)))
    .toEqual([16n, 100n, 100n, 100n, 100n, 100n]);
}, { timeout: 120_000 });

test("all stop modes submit and restore their selected allowance and campaign", async ({ page }) => {
  const runRequests = [];
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith("/api/runs")) runRequests.push(request.postDataJSON());
  });
  await page.goto("/");
  const startNewRun = async (mode, allowance, configure) => {
    const expectedRequestCount = runRequests.length + 1;
    await page.locator("#solve-mode").selectOption(mode);
    await configure();
    await page.locator("#new-solve-run").click();
    await expect.poll(() => runRequests.length).toBe(expectedRequestCount);
    await expect.poll(async () => page.evaluate(() =>
      JSON.parse(localStorage.getItem("p18-browser-solve-run-v3"))?.mode)).toBe(mode);
    await expect(page.locator("#solve-output")).toContainText(`Assigned: 0 / ${allowance} candidates`);
    const body = runRequests.at(-1);
    expect(body.campaignId).toBe("demo-length-2");
    expect(body.candidateAllowance).toBe(String(allowance));
    expect(body.stopCondition.kind).toBe(mode);
    if (mode === "duration") expect(body.stopCondition.durationMs).toBe(60_000);
    if (mode === "deadline") expect(Date.parse(body.stopCondition.deadlineAt)).toBeGreaterThan(Date.now());
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("p18-browser-solve-run-v3")));
    expect(saved).toMatchObject({ mode, allowance: String(allowance), campaignId: "demo-length-2", length: 2 });
    await page.reload();
    await expect(page.locator("#solve-mode")).toHaveValue(mode);
    await expect(page.locator(mode === "count" ? "#solve-count" : "#solve-allowance"))
      .toHaveValue(String(allowance));
  };

  await startNewRun("count", 11, async () => await page.locator("#solve-count").fill("11"));
  await startNewRun("duration", 17, async () => {
    await page.locator("#solve-duration").fill("1");
    await page.locator("#solve-allowance").fill("17");
  });
  await startNewRun("deadline", 19, async () => {
    await page.locator("#solve-deadline-date").fill("2030-12-06");
    await page.locator("#solve-deadline-time").fill("06:00");
    await page.locator("#solve-time-zone").fill("Australia/Sydney");
    await page.locator("#solve-allowance").fill("19");
  });
  await startNewRun("manual", 23, async () => await page.locator("#solve-allowance").fill("23"));

  expect(runRequests.map(request => request.stopCondition.kind)).toEqual(["count", "duration", "deadline", "manual"]);
  await page.evaluate(() => {
    localStorage.setItem("p18-demo-length-2-run-v2", localStorage.getItem("p18-browser-solve-run-v3"));
    localStorage.setItem("p18-demo-length-2-guest-v1", "ready");
    localStorage.removeItem("p18-browser-solve-run-v3");
    localStorage.removeItem("p18-browser-guest-v2");
  });
  await page.reload();
  await expect(page.locator("#solve-mode")).toHaveValue("manual");
  await expect(page.locator("#solve-allowance")).toHaveValue("23");
  await startNewRun("manual", 23, async () => {});
  const migrated = await page.evaluate(() => ({
    run: JSON.parse(localStorage.getItem("p18-browser-solve-run-v3")),
    guest: localStorage.getItem("p18-browser-guest-v2"),
  }));
  expect(migrated.run).toMatchObject({ mode: "manual", allowance: "23", campaignId: "demo-length-2", length: 2 });
  expect(migrated.guest).toBe("ready");
});

test("expired duration stays undispatched after pause and hidden-tab return", async ({ page }) => {
  await page.clock.install();
  let leaseCount = 0;
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/runs\/[^/]+\/lease$/.test(request.url())) leaseCount++;
  });
  await page.route("**/evaluator-worker.js", route => route.fulfill({
    contentType: "text/javascript",
    body: `self.onmessage = ({data}) => {
      if (data.type === "solve-unit") self.postMessage({type: "solve-progress", completed: "0", total: "1"});
      if (data.type === "cancel") self.postMessage({type: "solve-cancelled"});
    };`,
  }));
  await page.goto("/");
  await page.locator("#solve-mode").selectOption("duration");
  await page.locator("#solve-duration").fill("1");
  await page.locator("#solve-unit-size").fill("1");
  await page.locator("#solve-unit").click();
  await expect(page.locator("#solve-output")).toContainText("Evaluating 0 / 1");
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.locator("#solve-output")).toContainText("paused", { timeout: 10_000 });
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
  await page.goto("/");
  await page.locator("#solve-mode").selectOption("deadline");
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
  await page.goto("/");
  await page.locator("#solve-mode").selectOption("deadline");
  await page.locator("#solve-deadline-date").fill("2027-12-06");
  await page.locator("#solve-deadline-time").fill("06:00");
  await page.locator("#solve-time-zone").fill("Australia/Sydney");
  await page.locator("#new-solve-run").click();
  await expect(page.locator("#solve-output")).toContainText("Server expiry (UTC): 2027-12-05T19:00:00.000Z");
  const savedExpiry = await page.evaluate(() => JSON.parse(localStorage.getItem("p18-browser-solve-run-v3")).expiresAt);
  expect(savedExpiry).toBe("2027-12-05T19:00:00.000Z");
  await page.locator("#solve-time-zone").fill("America/Los_Angeles");
  await expect(page.locator("#solve-deadline-preview")).toContainText("America/Los_Angeles");
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("p18-browser-solve-run-v3")).expiresAt)).toBe(savedExpiry);
  await page.reload();
  await expect(page.locator("#solve-output")).toContainText("Server expiry (UTC): 2027-12-05T19:00:00.000Z");
  await expect(page.locator("#solve-time-zone")).toHaveValue("Australia/Sydney");
});

test("stopping before the worker finishes never submits a partial unit", async ({ page }) => {
  let resultSubmissions = 0;
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/runs\/[^/]+\/results$/.test(request.url())) resultSubmissions++;
  });
  await page.route("**/wasm/machine.js", async route => {
    await new Promise(resolve => setTimeout(resolve, 400));
    await route.continue();
  });
  await page.goto("/");
  await page.locator("#solve-length").selectOption("demo-length-3");
  await page.locator("#solve-count").fill("100");
  await page.locator("#solve-unit-size").fill("100");
  await page.locator("#solve-unit").click();
  await expect(page.locator("#solve-output")).toContainText("Assigned 100 IDs");
  await page.locator("#stop-solve").click();
  await expect(page.locator("#solve-output")).toContainText("stopped", { timeout: 10_000 });
  expect(resultSubmissions).toBe(0);
});

test("WebGPU shader executes when a usable adapter is exposed @webgpu", async ({ page }) => {
  const result = await evaluate(page, { length: 1, id: "0", backend: "gpu" });
  test.skip(result.backend !== "webgpu", `WebGPU unavailable: ${result.gpu?.reason ?? "adapter test did not execute"}`);
  expect(result).toMatchObject({ outcome: "halted", backend: "webgpu", steps: "1" });
});

test("assigned-unit WebGPU matches WASM across lengths, ties, tiny ranges, and uint32 edges @webgpu", async ({ page }) => {
  await page.goto("/");
  const hasAdapter = await page.evaluate(async () => Boolean(await navigator.gpu?.requestAdapter()));
  test.skip(!hasAdapter, "Playwright Chromium did not expose a WebGPU adapter");
  const cases = [
    { length: 1, start: 8n, end: 10n },
    { length: 2, start: 128n, end: 130n }, // two tied winners
    { length: 4, start: 0x8000n, end: 0x8001n },
    { length: 8, start: 0x8000_0000n, end: 0x8000_0001n },
    { length: 8, start: 0x8097_54f4n, end: 0x8097_54f5n, intensity: "low" }, // loop exceeds the 8-step GPU budget
    { length: 8, start: 0xffff_ffffn, end: 0x1_0000_0000n },
  ];
  for (const fixture of cases) {
    const assignment = syntheticAssignment(fixture.length, fixture.start, fixture.end);
    const intensity = fixture.intensity ?? "high";
    const cpu = await evaluateAssignedUnit(page, assignment, "cpu", intensity);
    const gpu = await evaluateAssignedUnit(page, assignment, "gpu", intensity);
    expect(gpu.backendUsed).toBe("webgpu");
    expect(gpu.result).toEqual(cpu.result);
    expect(gpu.contentHash).toBe(cpu.contentHash);
    if (fixture.intensity === "low") expect(gpu.gpuFallbackCandidates).toBe(1);
    if (fixture.start === 128n) expect(gpu.result.winners).toHaveLength(2);
  }
});

test("WebGPU backend receives and records an exact 100-ID Solve unit @webgpu", async ({ page }) => {
  await page.goto("/");
  const hasAdapter = await page.evaluate(async () => Boolean(await navigator.gpu?.requestAdapter()));
  test.skip(!hasAdapter, "Playwright Chromium did not expose a WebGPU adapter");
  await page.locator("#solve-count").fill("100");
  await page.locator("#solve-unit-size").fill("100");
  await page.locator("#solve-backend").selectOption("gpu");
  await page.locator("#solve-intensity").selectOption("balanced");
  await page.locator("#solve-unit").click();
  await expect(page.locator("#solve-output")).toContainText("Received: 100", { timeout: 60_000 });
  await expect(page.locator("#solve-backend-status")).toContainText("completed with WebGPU");
  const runId = await page.evaluate(() => JSON.parse(localStorage.getItem("p18-browser-solve-run-v3")).runId);
  const status = await page.evaluate(async id => (await fetch(`/api/runs/${encodeURIComponent(id)}`)).json(), runId);
  expect(pageItems(status.receipts)).toHaveLength(1);
  expect(status.submittedCandidates).toBe("100");
  expect(pageItems(status.receipts)[0].validation).toBe("pending");
  expect(pageItems(status.evidence)[0].assurance).toBe("unselected");
});

test("WebGPU exhaustive range totals match native C goldens for lengths one through four @webgpu", async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto("/");
  const hasAdapter = await page.evaluate(async () => Boolean(await navigator.gpu?.requestAdapter()));
  test.skip(!hasAdapter, "Playwright Chromium did not expose a WebGPU adapter");
  for (const expected of nativeSearchGoldens) {
    const result = await searchRange(page, expected.length, "webgpu");
    expect(result).toMatchObject({ backend: "webgpu+wasm-completion", ...expected });
    expect(result.gpuCandidates + result.gpuFallbackCandidates).toBe(expected.candidateIdsVisited);
  }
});

test("account controls require sign-in before participation", async ({ page }) => {
  await page.route("**/api/account/session", route => route.fulfill({ status: 401, json: { authenticated: false } }));
  await page.goto("/");
  await expect(page.locator("#account-status")).toHaveText("You need to sign in before your browser can reserve candidate ranges.");
  await expect(page.locator("#account-sign-in")).toBeVisible();
  await expect(page.locator("#account-logout")).toBeHidden();
  await expect(page.locator('#account-sign-in form[action="/api/account/google/start"]')).toHaveAttribute("method", "post");
  await expect(page.locator('#account-sign-in form[action="/api/account/github/start"]')).toHaveAttribute("method", "post");
});

test("authenticated account controls allow sign-out", async ({ page }) => {
  let authenticated = true;
  let logoutRequest;
  await page.route("**/api/account/session", route => route.fulfill(authenticated
    ? { status: 200, json: { authenticated: true } }
    : { status: 401, json: { authenticated: false } }));
  await page.route("**/api/account/logout", async route => {
    logoutRequest = { method: route.request().method(), body: route.request().postDataJSON() };
    authenticated = false;
    await route.fulfill({ status: 204, body: "" });
  });
  await page.goto("/");
  await expect(page.locator("#account-status")).toHaveText("Your account is signed in. Individual search stats are not available yet.");
  await expect(page.locator("#account-sign-in")).toBeHidden();
  await page.locator('#account-logout button').click();
  await expect(page.locator("#account-status")).toHaveText("You need to sign in before your browser can reserve candidate ranges.");
  expect(logoutRequest).toEqual({ method: "POST", body: {} });
});

test("public contribution snapshot renders exact ledger units and aliases as text", async ({ page }) => {
  await page.route("**/api/account/session", route => route.fulfill({ status: 401, json: { authenticated: false } }));
  await page.route("**/api/leaderboard/contributions?limit=20", route => route.fulfill({ json: {
    refreshedAtMs: 1_800_000_000_000,
    rows: [{ rank: 1, alias: "<volunteer>", lifetime: { search: "9007199254740993", validation: "2", total: "9007199254740995" },
      last30Days: { search: "8", validation: "1", total: "9" } }],
  } }));
  await page.goto("/");
  await expect(page.locator("#credits-status")).toHaveText("Current public contribution snapshot.");
  await expect(page.locator("#credits-table tbody td")).toHaveText([
    "1", "<volunteer>", "9007199254740993", "2", "9007199254740995", "9",
  ]);
  await expect(page.locator("#credits-table tbody td").nth(1)).toHaveText("<volunteer>");
  await expect(page.locator("#credits-table tbody td").nth(2)).toHaveText("9007199254740993");
  await expect(page.locator("#credits-heading")).toHaveText("Contribution Credits");
});

test("public contribution snapshot shows a clear empty state before first refresh", async ({ page }) => {
  await page.route("**/api/account/session", route => route.fulfill({ status: 401, json: { authenticated: false } }));
  await page.route("**/api/leaderboard/contributions?limit=20", route => route.fulfill({
    status: 200, json: { refreshedAtMs: 0, rows: [] },
  }));
  await page.goto("/");
  await expect(page.locator("#credits-status")).toHaveText("No public contribution snapshot is available yet.");
  await expect(page.locator("#credits-table")).toBeHidden();
  await expect(page.locator("#credits-section")).toContainText("not payments or a claim of exhaustive verification");
});
