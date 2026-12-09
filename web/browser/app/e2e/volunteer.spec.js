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
  await expect(page.locator(".brand-mark")).toHaveAttribute("src", "/brand-mark.svg");
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute("href", "/brand-mark.svg");
  expect((await page.request.get("/brand-mark.svg")).status()).toBe(200);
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
  await expect(page.locator("#solve-output")).toContainText("Ready. Review your saved run configuration");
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
  await page.getByRole("button", { name: /configure a run/i }).click();
  await expect(page).toHaveURL(/\/run-configuration$/);
  await expect(page.getByRole("heading", { name: "Run configuration" })).toBeVisible();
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

test("run type and schedule settings save locally and stay separate from the campaign page", async ({ page }) => {
  await page.route("**/api/account/session", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ authenticated: true }) }));
  await page.route("**/api/campaigns", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [{ campaignId: "longest-program-search", length: 16 }] }) }));
  await page.route("**/api/leaderboard/contributions?limit=20", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ refreshedAtMs: 0, rows: [] }) }));
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Start run" })).toBeVisible();
  await expect(page.locator(".run-configuration-page")).toBeHidden();
  await page.getByRole("link", { name: "Run setup" }).click();
  await expect(page).toHaveURL(/\/run-configuration$/);
  await expect(page.locator("#solve-cpu-workers")).toHaveValue("auto");
  await page.locator("#solve-backend").selectOption("cpu");
  await page.locator("#solve-cpu-workers").selectOption("3");
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("p18-run-configuration-v1")))).toMatchObject({
    backend: "cpu", cpuWorkers: "3",
  });
  await page.reload();
  await expect(page.locator("#solve-backend")).toHaveValue("cpu");
  await expect(page.locator("#solve-cpu-workers")).toHaveValue("3");
  await page.locator('input[name="run-type"][value="schedule"]').check();
  await page.locator("#solve-schedule-start").fill("07:30");
  await page.locator("#solve-schedule-end").fill("11:45");
  await page.locator('input[name="schedule-day"][value="sun"]').check();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("p18-run-configuration-v1")))).toMatchObject({
    mode: "schedule", scheduleStart: "07:30", scheduleEnd: "11:45",
  });
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("p18-run-configuration-v1")).scheduleWeekdays)).toContain("sun");
  await page.reload();
  await expect(page.locator('input[name="run-type"][value="schedule"]')).toBeChecked();
  await expect(page.locator("#solve-schedule-start")).toHaveValue("07:30");
  await page.locator('input[name="run-type"][value="count"]').check();
  await expect(page.locator("#solve-count-label")).toBeVisible();
  await page.locator("#solve-count").fill("4096");
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("p18-run-configuration-v1")))).toMatchObject({ mode: "count", count: "4096" });
  await page.locator('input[name="run-type"][value="schedule"]').check();
  await page.getByRole("link", { name: "Campaign", exact: true }).click();
  await expect(page.getByRole("button", { name: "Start run" })).toBeVisible();
  await expect(page.locator(".run-configuration-page")).toBeHidden();
});

test("scheduled run options show, save, and restore selected days, hours, and local time zone", async ({ page }) => {
  await page.route("**/api/account/session", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ authenticated: true }) }));
  await page.route("**/api/campaigns", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [{ campaignId: "longest-program-search", length: 16 }] }) }));
  await page.route("**/api/leaderboard/contributions?limit=20", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ refreshedAtMs: 0, rows: [] }) }));

  await page.goto("/run-configuration");
  const scheduleFields = page.locator("#solve-schedule-fields");
  await expect(scheduleFields).toBeHidden();
  await page.locator('input[name="run-type"][value="schedule"]').check();
  await expect(scheduleFields).toBeVisible();

  for (const day of ["mon", "wed", "fri"]) await page.locator(`input[name="schedule-day"][value="${day}"]`).uncheck();
  await page.locator('input[name="schedule-day"][value="sat"]').check();
  await page.locator("#solve-schedule-start").fill("06:15");
  await page.locator("#solve-schedule-end").fill("08:45");

  const localTimeZone = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
  await expect(page.locator("#schedule-time-zone-label")).toHaveText(localTimeZone);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("p18-run-configuration-v1")))).toMatchObject({
    mode: "schedule",
    scheduleStart: "06:15",
    scheduleEnd: "08:45",
    scheduleWeekdays: ["tue", "thu", "sat"],
    scheduleTimeZone: localTimeZone,
  });

  await page.locator('input[name="run-type"][value="manual"]').check();
  await expect(scheduleFields).toBeHidden();
  await page.locator('input[name="run-type"][value="schedule"]').check();
  await expect(scheduleFields).toBeVisible();
  await page.reload();
  await expect(page.locator('input[name="run-type"][value="schedule"]')).toBeChecked();
  await expect(page.locator("#solve-schedule-start")).toHaveValue("06:15");
  await expect(page.locator("#solve-schedule-end")).toHaveValue("08:45");
  await expect(page.locator("#schedule-time-zone-label")).toHaveText(localTimeZone);
  for (const day of ["tue", "thu", "sat"]) await expect(page.locator(`input[name="schedule-day"][value="${day}"]`)).toBeChecked();
  for (const day of ["mon", "wed", "fri", "sun"]) await expect(page.locator(`input[name="schedule-day"][value="${day}"]`)).not.toBeChecked();
});

test("configured multicore WASM searches disjoint real worker ranges and submits one complete result", async ({ page }) => {
  let leased = false;
  let submitted;
  await page.addInitScript(() => localStorage.setItem("p18-run-configuration-v1", JSON.stringify({
    mode: "manual", backend: "cpu", cpuWorkers: "2", intensity: "balanced", unitSize: "10",
  })));
  await page.route("**/api/account/session", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ authenticated: true }) }));
  await page.route("**/api/campaigns", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [{ campaignId: "longest-program-search", length: 16 }] }) }));
  await page.route("**/api/leaderboard/contributions?limit=20", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ refreshedAtMs: 0, rows: [] }) }));
  await page.route("**/api/guest-session", route => route.fulfill({ status: 201, contentType: "application/json", body: "{}" }));
  await page.route("**/api/config", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ leaseRenewalIntervalMs: 60_000 }) }));
  await page.route("**/api/runs", route => {
    if (route.request().method() === "POST") return route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ run: { runId: "run-multicore", state: "created" } }) });
    return route.fallback();
  });
  await page.route("**/api/runs/run-multicore", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
    run: { runId: "run-multicore", state: "active", candidateAllowance: "10", allocatedCandidates: "2" },
    submittedCandidates: "0", outstandingCandidates: "0", receipts: [], evidence: [],
  }) }));
  await page.route("**/api/runs/run-multicore/lease", route => {
    if (leased) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ status: "exhausted" }) });
    leased = true;
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ status: "leased", assignments: [{
      protocolVersion: 1, jobId: "job-multicore", campaignId: "longest-program-search", runId: "run-multicore", length: 1,
      interval: { startId: "8", endId: "10" }, lease: { generation: "1", token: "test-token" },
      evaluator: { semanticsRevision: "test-v1", buildId: "test-build" },
    }] }) });
  });
  await page.route("**/api/runs/run-multicore/results", async route => {
    submitted = route.request().postDataJSON();
    const payload = submitted;
    return route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ receipt: {
      state: "received", validation: "pending", submissionId: payload.submissionId,
      contentHash: payload.contentHash, jobId: payload.assignment.jobId, result: payload.result,
    } }) });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Start run" }).click();
  await expect.poll(() => submitted, { timeout: 15_000 }).not.toBeUndefined();
  expect(submitted.result.interval).toEqual({ startId: "8", endId: "10" });
  expect(BigInt(submitted.result.outcomes.halted) + BigInt(submitted.result.outcomes.cycled) +
    BigInt(submitted.result.outcomes.pruned) + BigInt(submitted.result.outcomes.errors)).toBe(2n);
  await expect(page.locator("#solve-backend-status")).toContainText("multicore WASM CPU (2 workers)");
});

test("scheduled run does not request work outside its selected window", async ({ page }) => {
  const runRequests = [];
  await page.route("**/api/account/session", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ authenticated: true }) }));
  await page.route("**/api/campaigns", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [{ campaignId: "longest-program-search", length: 16 }] }) }));
  await page.route("**/api/leaderboard/contributions?limit=20", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ refreshedAtMs: 0, rows: [] }) }));
  await page.route("**/api/runs", route => { runRequests.push(route.request().method()); return route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ run: { runId: "must-not-start-outside-window", state: "created" } }) }); });
  await page.goto("/run-configuration");
  await expect(page.getByRole("heading", { name: "Run configuration" })).toBeVisible();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("p18-run-configuration-v1"))).not.toBeNull();
  await page.locator('input[name="run-type"][value="schedule"]').check();
  for (const day of await page.locator('input[name="schedule-day"]').all()) await day.uncheck();
  const previousDay = await page.evaluate(() => ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][(new Date().getDay() + 6) % 7]);
  await page.locator(`input[name="schedule-day"][value="${previousDay}"]`).check();
  await page.locator("#solve-schedule-start").fill("00:00");
  await page.locator("#solve-schedule-end").fill("00:01");
  await page.getByRole("link", { name: "Campaign", exact: true }).click();
  await page.locator("#solve-unit").click();
  await expect(page.locator("#solve-output")).toContainText("The schedule is active. This page will start work during its configured window.");
  expect(runRequests).toEqual([]);
  await expect(page.locator("#solve-unit")).toHaveText(/Cancel schedule/);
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
  await page.getByRole("link", { name: "Sign in / create account", exact: true }).click();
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
