import { expect, test } from "@playwright/test";

test("React volunteer page explains the campaign and requires an account before starting", async ({ page }) => {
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
  await expect(page.getByText("An account is required to reserve a search range.")).toBeVisible();
  await expect(page.locator("#solve-length-label")).toBeHidden();
  await expect(page.getByLabel("Campaign details")).toContainText("server-selected 7-nibble prefix");
  await expect(page.getByLabel("Campaign details")).toContainText("remaining 9 nibbles");
  await expect(page.locator("#solve-unit")).toBeDisabled();
  await expect(page.getByRole("cell", { name: "MintFox" })).toHaveCount(0);
  await page.getByRole("link", { name: "Leaderboard", exact: true }).click();
  await expect(page).toHaveURL(/\/leaderboard$/);
  await expect(page.getByRole("cell", { name: "MintFox" })).toBeVisible();
  await expect(page.getByRole("heading", { name: /help search for the longest-running program/i })).toHaveCount(0);
  await page.getByRole("link", { name: "Campaign", exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator("#solve-output")).toContainText("Ready. Choose your contribution settings");
  await expect(page.locator("#pause-solve")).toBeDisabled();
  expect(await page.evaluate(() => window.__workerStarts)).toBe(0);
  await page.getByRole("button", { name: /create an account to volunteer/i }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole("heading", { name: "Sign in to participate" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Continue with Google" })).toBeVisible();
  await expect(page.getByRole("heading", { name: /help search for the longest-running program/i })).toHaveCount(0);
});

test("signed-in volunteers can proceed to campaign setup", async ({ page }) => {
  await page.route("**/api/account/session", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
    authenticated: true,
    processedRanges: "128",
    bestByProgramLength: [
      { programLength: 4, outputLength: "18", program: "RLLR", candidateRange: "prefix 8F31B72 · candidates 0000–03FF" },
      { programLength: 8, outputLength: "103", program: "RRLLRLRR", candidateRange: "prefix 4C90A1E · candidates 1400–17FF" },
    ],
  }) }));
  await page.route("**/api/campaigns", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [{ campaignId: "longest-program-search", length: 16 }] }) }));
  await page.route("**/api/leaderboard/contributions?limit=20", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ refreshedAtMs: 0, rows: [] }) }));
  await page.goto("/");
  await expect(page.locator("#solve-unit")).toBeEnabled();
  await page.getByRole("button", { name: /volunteer my browser/i }).click();
  await expect(page.locator("#solve-heading")).toBeInViewport();
  await page.getByRole("link", { name: "Account", exact: true }).first().click();
  await expect(page).toHaveURL(/\/account$/);
  await expect(page.getByRole("heading", { name: "Account & results" })).toBeVisible();
  await expect(page.getByText("128")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Personal bests by program length" })).toBeVisible();
  await expect(page.getByRole("cell", { name: "18" })).toBeVisible();
  await expect(page.getByRole("cell", { name: "RLLR", exact: true })).toBeVisible();
  await expect(page.getByRole("cell", { name: /prefix 8F31B72 · candidates 0000–03FF/ })).toBeVisible();
  await expect(page.getByRole("row", { name: /8 nibbles 103 RRLLRLRR prefix 4C90A1E/ })).toBeVisible();
  await expect(page.getByRole("heading", { name: /help search for the longest-running program/i })).toHaveCount(0);
  await page.reload();
  await expect(page).toHaveURL(/\/account$/);
  await expect(page.getByRole("heading", { name: "Personal bests by program length" })).toBeVisible();
});

test("account sign-in prepares a guest identity for account linking before OAuth", async ({ page }) => {
  const requestOrder = [];
  await page.route("**/api/account/session", route => route.fulfill({ status: 401, contentType: "application/json", body: "{}" }));
  await page.route("**/api/campaigns", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [{ campaignId: "longest-program-search", length: 16 }] }) }));
  await page.route("**/api/leaderboard/contributions?limit=20", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ refreshedAtMs: 0, rows: [] }) }));
  await page.route("**/api/guest-session", route => {
    requestOrder.push("guest-session");
    return route.fulfill({ status: 201, contentType: "application/json", headers: { "set-cookie": "p18_guest=browser-session-token-12345678901234567890; Path=/; SameSite=Lax" }, body: JSON.stringify({ guestSession: { createdAt: 0 } }) });
  });
  await page.route("**/api/account/google/start", route => {
    requestOrder.push("oauth-start");
    return route.fulfill({ status: 200, contentType: "text/plain", body: "OAuth flow started" });
  });
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.getByRole("button", { name: "Continue with Google" }).click();
  await expect.poll(() => requestOrder).toEqual(["guest-session", "oauth-start"]);
});

test("service failures preserve sign-in access and expose retryable states", async ({ page }) => {
  await page.route("**/api/account/session", route => route.fulfill({ status: 401, contentType: "application/json", body: "{}" }));
  await page.route("**/api/campaigns", route => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "offline" }) }));
  await page.route("**/api/leaderboard/contributions?limit=20", route => route.fulfill({ status: 503, contentType: "application/json", body: "{}" }));
  await page.goto("/");
  await expect(page.getByText("Campaign settings are unavailable. Please try again later.")).toBeVisible();
  await expect(page.locator("#solve-unit")).toBeVisible();
  await expect(page.locator("#solve-unit")).toBeDisabled();
  await expect(page.locator("#solve-output")).toContainText("Solve campaigns could not be loaded");
  await page.getByRole("link", { name: "Leaderboard", exact: true }).click();
  await expect(page).toHaveURL(/\/leaderboard$/);
  await expect(page.getByText("Leaderboard is temporarily unavailable.")).toBeVisible();
  await expect(page.getByRole("heading", { name: /help search for the longest-running program/i })).toHaveCount(0);
});
