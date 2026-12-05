import { expect, test } from "@playwright/test";

async function evaluate(page, { length, id, backend }) {
  await page.goto("/");
  await page.locator("#length").fill(String(length));
  await page.locator("#id").fill(id);
  await page.locator("#backend").selectOption(backend);
  await page.locator("#start").click();
  await expect(page.locator("#output")).toContainText('"outcome"', { timeout: 20_000 });
  return JSON.parse(await page.locator("#output").textContent());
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

test("invalid candidate IDs are rejected before a worker starts", async ({ page }) => {
  await page.goto("/");
  await page.locator("#length").fill("1");
  await page.locator("#id").fill("16");
  await page.locator("#backend").selectOption("cpu");
  await page.locator("#start").click();
  await expect(page.locator("#output")).toHaveText("candidate ID is outside its declared length");
  await expect(page.locator("#cancel")).toBeDisabled();
});

test("evaluator form renders its visual baseline", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("h1")).toHaveText("4917 browser search lab");
  await expect(page.locator("#start")).toBeEnabled();
  await expect(page).toHaveScreenshot("evaluator-form.png", { fullPage: true });
});

test("browser search exhausts the length-one candidate IDs", async ({ page }) => {
  await page.goto("/");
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

test("guest solves exactly 100 assigned length-two IDs and receives a pending durable receipt", async ({ page }) => {
  let submitted;
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/runs\/[^/]+\/results$/.test(request.url()))
      submitted = request.postDataJSON();
  });
  await page.goto("/");
  await page.locator("#solve-unit").click();
  await expect(page.locator("#solve-output")).toContainText("Received — pending validation", { timeout: 30_000 });
  expect(submitted).toBeTruthy();
  const assignment = submitted.assignment;
  const result = submitted.result;
  const width = BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId);
  expect(width).toBe(100n);
  expect(assignment.length).toBe(2);
  expect(BigInt(result.outcomes.halted) + BigInt(result.outcomes.cycled) +
    BigInt(result.outcomes.pruned) + BigInt(result.outcomes.errors)).toBe(100n);
  expect(result.outcomes.errors).toBe("0");
  expect(result.winners.every(winner => winner.score === result.bestScore)).toBe(true);
  expect(new Set(result.winners.map(winner => winner.id)).size).toBe(result.winners.length);

  const status = await page.evaluate(async runId => {
    const response = await fetch(`/api/runs/${encodeURIComponent(runId)}`, { credentials: "same-origin" });
    return { status: response.status, body: await response.json() };
  }, assignment.runId);
  expect(status.status).toBe(200);
  expect(status.body.receipts).toHaveLength(1);
  expect(status.body.receipts[0].validation).toBe("pending");
  await expect.poll(async () => {
    const latest = await page.evaluate(async runId => {
      const response = await fetch(`/api/runs/${encodeURIComponent(runId)}`, { credentials: "same-origin", cache: "no-store" });
      return response.json();
    }, assignment.runId);
    const evidence = latest.evidence?.[0];
    return evidence?.intervalReported && evidence.winners.every(winner =>
      winner.replayState === "replayed" || winner.replayState === "rejected");
  }, { timeout: 15_000 }).toBe(true);
  const finalStatus = await page.evaluate(async runId => {
    const response = await fetch(`/api/runs/${encodeURIComponent(runId)}`, { credentials: "same-origin", cache: "no-store" });
    return response.json();
  }, assignment.runId);
  expect(finalStatus.pendingIngestionCount).toBe(0);
  expect(finalStatus.evidence[0].assurance).toBe("unselected");
  expect(finalStatus.evidence[0].winners.map(winner => winner.candidateId).sort())
    .toEqual(result.winners.map(winner => winner.id).sort());
  expect(finalStatus.evidence[0].winners.every(winner => winner.replayState === "replayed")).toBe(true);
});

test("stopping before evaluation starts never submits a partial unit", async ({ page }) => {
  let resultSubmissions = 0;
  page.on("request", request => {
    if (request.method() === "POST" && /\/api\/runs\/[^/]+\/results$/.test(request.url())) resultSubmissions++;
  });
  await page.route("**/api/guest-session", async route => {
    await new Promise(resolve => setTimeout(resolve, 250));
    await route.continue();
  });
  await page.goto("/");
  await page.locator("#solve-unit").click();
  await page.locator("#stop-solve").click();
  await expect(page.locator("#solve-output")).toHaveText("Stopped. No partial unit was submitted.");
  await page.waitForTimeout(350);
  expect(resultSubmissions).toBe(0);
});

test("WebGPU shader executes when a usable adapter is exposed @webgpu", async ({ page }) => {
  const result = await evaluate(page, { length: 1, id: "0", backend: "gpu" });
  test.skip(result.backend !== "webgpu", `WebGPU unavailable: ${result.gpu?.reason ?? "adapter test did not execute"}`);
  expect(result).toMatchObject({ outcome: "halted", backend: "webgpu", steps: "1" });
});

test("WebGPU range search matches the exact length-three CPU totals @webgpu", async ({ page }) => {
  await page.goto("/");
  const hasAdapter = await page.evaluate(async () => Boolean(await navigator.gpu?.requestAdapter()));
  test.skip(!hasAdapter, "Playwright Chromium did not expose a WebGPU adapter");
  await page.locator("#search-length").selectOption("3");
  await page.locator("#search-backend").selectOption("webgpu");
  await page.locator("#search").click();
  await expect(page.locator("#search-output")).toContainText('"schema": "4917-browser-search-v1"', { timeout: 60_000 });
  const result = JSON.parse(await page.locator("#search-output").textContent());
  expect(result).toMatchObject({
    backend: "webgpu+wasm-completion",
    length: 3,
    candidateIdsVisited: 3840,
    staticallyPruned: 2028,
    halted: 1704,
    cycled: 108,
    errors: 0,
    bestOutputCharacters: "3",
    winnerCount: 6,
    firstWinnerProgram: [8, 10, 8],
  });
  expect(result.gpuCandidates + result.gpuFallbackCandidates).toBe(3840);
});
