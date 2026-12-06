import { expect, test } from "@playwright/test";

test("React volunteer page loads campaigns and leaderboard without auto-starting compute", async ({ page }) => {
  await page.addInitScript(() => {
    window.__workerStarts = 0;
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      constructor(...args) { super(...args); window.__workerStarts++; }
    };
  });
  await page.route("**/api/account/session", route => route.fulfill({ status: 401, contentType: "application/json", body: "{}" }));
  await page.route("**/api/campaigns", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [
    { campaignId: "longest-program-search", length: 16 },
  ] }) }));
  await page.route("**/api/leaderboard/contributions?limit=20", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
    refreshedAtMs: 1_800_000_000_000,
    rows: [{ rank: 1, alias: "MintFox", lifetime: { search: "10", validation: "2", total: "12" }, last30Days: { total: "6" } }],
  }) }));

  await page.goto("/");
  await expect(page.getByRole("heading", { name: /help search for the longest-running program/i })).toBeVisible();
  await expect(page.locator("#solve-length-label")).toBeHidden();
  await expect(page.getByLabel("Campaign details")).toContainText("server-selected 7-nibble prefix");
  await expect(page.getByLabel("Campaign details")).toContainText("remaining 9 nibbles");
  await expect(page.getByRole("cell", { name: "MintFox" })).toBeVisible();
  await expect(page.locator("#solve-output")).toContainText("Ready. Choose your contribution settings");
  await expect(page.locator("#pause-solve")).toBeDisabled();
  expect(await page.evaluate(() => window.__workerStarts)).toBe(0);
  await page.getByRole("button", { name: /volunteer my browser/i }).click();
  await expect(page.locator("#solve-heading")).toBeInViewport();
});

test("service failures preserve guest access and expose retryable states", async ({ page }) => {
  await page.route("**/api/account/session", route => route.fulfill({ status: 401, contentType: "application/json", body: "{}" }));
  await page.route("**/api/campaigns", route => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "offline" }) }));
  await page.route("**/api/leaderboard/contributions?limit=20", route => route.fulfill({ status: 503, contentType: "application/json", body: "{}" }));
  await page.goto("/");
  await expect(page.getByText("Campaign settings are unavailable. Please try again later.")).toBeVisible();
  await expect(page.getByText("Leaderboard is temporarily unavailable.")).toBeVisible();
  await expect(page.locator("#solve-unit")).toBeVisible();
  await expect(page.locator("#solve-output")).toContainText("Solve campaigns could not be loaded");
});
