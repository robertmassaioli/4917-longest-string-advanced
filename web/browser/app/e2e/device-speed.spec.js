import { expect, test } from "@playwright/test";

test("speed test keeps the screen awake while measuring and releases it when finished", async ({ page }) => {
  await page.addInitScript(() => {
    window.__wakeLockStats = { requests: 0, releases: 0, held: 0, heldDuringMeasurement: false, types: [] };
    Object.defineProperty(navigator, "wakeLock", { configurable: true, value: {
      request: async type => {
        const stats = window.__wakeLockStats;
        stats.requests++;
        stats.types.push(type);
        stats.held++;
        return {
          addEventListener() {},
          release: async () => { stats.releases++; stats.held--; },
        };
      },
    } });
    window.localStorage.setItem("p18-run-configuration-v1", JSON.stringify({ backend: "auto", cpuWorkers: "2" }));
    window.Worker = class {
      postMessage(message) {
        if (message.length > 1 && window.__wakeLockStats.held > 0) window.__wakeLockStats.heldDuringMeasurement = true;
        const elapsedSeconds = message.length === 1 ? 0.01 : 30;
        if (message.length > 1) {
          setTimeout(() => this.onmessage?.({ data: { type: "search-progress", backend: "wasm-cpu-packed-aggregate",
            elapsedSeconds, processed: 3_000_000, total: 3_000_000, rate: 100_000 } }), 0);
        }
        setTimeout(() => this.onmessage?.({ data: { type: "search-result", result: {
          backend: message.backend, elapsedSeconds, candidateIdsVisited: 100_000,
        } } }), 0);
      }
      terminate() {}
    };
  });
  await page.route("**/api/account/session", route => route.fulfill({ status: 401, contentType: "application/json", body: "{}" }));
  await page.route("**/api/campaigns", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [] }) }));
  await page.route("**/api/leaderboard/contributions?limit=20", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ refreshedAtMs: 0, rows: [] }) }));
  await page.route("**/api/leaderboard/winners?limit=20", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ refreshedAtMs: 0, rows: [] }) }));

  await page.goto("/");
  await page.getByRole("link", { name: "Device & speed" }).click();
  await page.getByRole("button", { name: "Run configured-backend speed test" }).click();
  await expect(page.getByText(/Recommended default: Automatic/)).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__wakeLockStats.releases)).toBe(1);
  const stats = await page.evaluate(() => window.__wakeLockStats);
  expect(stats.requests).toBe(1);
  expect(stats.types).toEqual(["screen"]);
  expect(stats.heldDuringMeasurement).toBe(true);
  expect(stats.held).toBe(0);
});
