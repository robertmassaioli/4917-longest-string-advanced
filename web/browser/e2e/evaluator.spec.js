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
