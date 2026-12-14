import { expect, test } from "@playwright/test";
import { AccountSessionResponse, ApiError, Campaign, CampaignListResponse, ConfigurationResponse, ContributionLeaderboardResponse,
  DevMagicLinkResponse,
  ContributionRow, ContributionTotals, runsProtobuf } from "../../protobuf-api.js";

const bytes = message => Buffer.from(message.serializeBinary());
const fulfillProto = (route, message, status = 200, headers = {}) => route.fulfill({ status,
  contentType: "application/protobuf", headers, body: bytes(message) });
const campaigns = items => {
  const message = new CampaignListResponse();
  message.setItemsList(items.map(item => new Campaign().setCampaignId(item.campaignId).setLength(item.length)));
  return message;
};
const accountSession = authenticated => new AccountSessionResponse().setAuthenticated(authenticated);
const config = maxLeaseDurationMs => new ConfigurationResponse().setMaxLeaseDurationMs(String(maxLeaseDurationMs))
  .setMaxOutstandingUnits(10).setMaxOutstandingCandidates("1000000");
const contributionTotals = value => new ContributionTotals().setSearch(value.search ?? "0")
  .setValidation(value.validation ?? "0").setTotal(value.total ?? "0");
const contributionSnapshot = (refreshedAtMs, rows) => {
  const message = new ContributionLeaderboardResponse().setRefreshedAtMs(String(refreshedAtMs));
  message.setRowsList(rows.map(row => new ContributionRow().setRank(row.rank).setAlias(row.alias)
    .setAliasSelected(row.aliasSelected).setRobohashId(row.robohashId)
    .setLifetime(contributionTotals(row.lifetime)).setLast30Days(contributionTotals(row.last30Days))));
  return message;
};
const leaseResponse = leased => {
  const response = new runsProtobuf.LeaseCandidateRangesResponse();
  if (!leased) return response.setOutcome(runsProtobuf.LeaseOutcome.LEASE_OUTCOME_EXHAUSTED);
  const assignment = new runsProtobuf.AssignedCandidateRange().setJobId("00000000-0000-4000-8000-000000000001")
    .setCampaignId("longest-program-search").setPrefix("0000000")
    .setLease(new runsProtobuf.LeaseMetadata().setGeneration("1").setToken("test-token")
      .setExpiresAtMs(String(Date.now() + 60 * 60 * 1000)))
    .setEvaluator(new runsProtobuf.EvaluatorIdentity().setSemanticsRevision("test-v1").setBuildId("test-build"));
  return response.setOutcome(runsProtobuf.LeaseOutcome.LEASE_OUTCOME_LEASED).setAssignmentsList([assignment]);
};
const runApiError = message => new ApiError().setMessage(message);

test("React volunteer page explains the campaign and requires an account before starting", async ({ page }) => {
  await page.addInitScript(() => {
    window.__workerStarts = 0;
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      constructor(...args) { super(...args); window.__workerStarts++; }
    };
  });
  await page.route("**/api/v1/account/session", route => fulfillProto(route, accountSession(false), 401));
  await page.route("**/api/v1/campaigns", route => fulfillProto(route, campaigns([
    { campaignId: "longest-program-search", length: 16 },
  ])));
  await page.route("**/api/v1/leaderboard/contributions?limit=20", route => fulfillProto(route, contributionSnapshot(
    1_800_000_000_000, [{ rank: 1, alias: "MintFox", aliasSelected: true, robohashId: "00000000-0000-4000-8000-000000000001",
      lifetime: { search: "10", validation: "2", total: "12" }, last30Days: { total: "6" } }])));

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
  await page.route("**/api/v1/account/session", route => fulfillProto(route, accountSession(true)));
  await page.route("**/api/v1/campaigns", route => fulfillProto(route, campaigns([{ campaignId: "longest-program-search", length: 16 }])));
  await page.route("**/api/v1/leaderboard/contributions?limit=20", route => fulfillProto(route, contributionSnapshot(0, [])));
  await page.goto("/");
  await expect(page.locator("#solve-unit")).toBeEnabled();
  await page.getByRole("button", { name: /configure a run/i }).click();
  await expect(page).toHaveURL(/\/run-configuration$/);
  await expect(page.getByRole("heading", { name: "Run configuration" })).toBeVisible();
  await page.getByRole("button", { name: /Open account menu/ }).click();
  await page.getByRole("link", { name: "Account & results" }).click();
  await expect(page).toHaveURL(/\/account$/);
  await expect(page.getByRole("heading", { name: "Account & results" })).toBeVisible();
  await expect(page.getByText("Your account is signed in. Individual search stats are not available yet.")).toBeVisible();
  await expect(page.getByRole("heading", { name: /help search for the longest-running program/i })).toHaveCount(0);
  await page.reload();
  await expect(page).toHaveURL(/\/account$/);
  await expect(page.getByText("Your account is signed in. Individual search stats are not available yet.")).toBeVisible();
});

test("a run speed preflight explains the fastest evaluator and batch before creating a run", async ({ page }) => {
  const runRequests = [];
  await page.addInitScript(() => {
    localStorage.setItem("p18-run-configuration-v1", JSON.stringify({ mode: "manual", backend: "cpu", cpuWorkers: "1", intensity: "balanced" }));
    window.__speedSearchCount = Number(localStorage.getItem("test-speed-search-count") ?? 0);
    window.Worker = class {
      postMessage(message) {
        if (message.type === "search") {
          window.__speedSearchCount++;
          localStorage.setItem("test-speed-search-count", String(window.__speedSearchCount));
        }
        const rate = message.backend === "webgpu" ? 2_000_000_000_000 : 1_000_000_000_000;
        const elapsedSeconds = message.length === 1 ? 1 : 30;
        setTimeout(() => this.onmessage?.({ data: { type: "search-result", result: {
          backend: message.backend === "webgpu" ? "webgpu" : "wasm-cpu-packed-aggregate",
          candidateIdsPerSecond: rate, elapsedSeconds, candidateIdsVisited: rate * elapsedSeconds,
        } } }), 0);
      }
      terminate() {}
    };
  });
  await page.route("**/api/v1/account/session", route => fulfillProto(route, accountSession(true)));
  await page.route("**/api/v1/campaigns", route => fulfillProto(route, campaigns([{ campaignId: "longest-program-search", length: 16 }])));
  await page.route("**/api/v1/leaderboard/contributions?limit=20", route => fulfillProto(route, contributionSnapshot(0, [])));
  await page.route("**/api/v1/config", route => fulfillProto(route, config(24 * 60 * 60 * 1000)));
  await page.route("**/api/v1/campaigns/*/leases", route => { runRequests.push(route.request().method()); return fulfillProto(route, leaseResponse(false)); });

  await page.goto("/");
  await page.getByRole("button", { name: "Start run" }).click();
  const dialog = page.getByRole("dialog", { name: "Your run is ready" });
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  await expect(dialog).toContainText("WebGPU");
  await expect(dialog).toContainText("5 candidate ranges at a time");
  await expect(dialog).toContainText("30-minute window");
  await expect(dialog).toContainText("sequentially");
  await expect.poll(() => page.evaluate(() => localStorage.getItem("p18-last-speed-test-v1") !== null)).toBe(true);
  const completedSpeedSearches = await page.evaluate(() => window.__speedSearchCount);
  expect(completedSpeedSearches).toBeGreaterThan(0);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.locator("[role=dialog]")).toHaveCount(0);

  await page.reload();
  await page.getByRole("link", { name: "Campaign", exact: true }).click();
  await page.getByRole("button", { name: "Start run" }).click();
  const reusedDialog = page.getByRole("dialog", { name: "Your run is ready" });
  await expect(reusedDialog).toBeVisible();
  await expect(reusedDialog).toContainText("Using the speed test saved on this device");
  expect(await page.evaluate(() => window.__speedSearchCount)).toBe(completedSpeedSearches);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.locator("[role=dialog]")).toHaveCount(0);
  expect(runRequests).toEqual([]);
});

test("run type and schedule settings save locally and stay separate from the campaign page", async ({ page }) => {
  await page.route("**/api/v1/account/session", route => fulfillProto(route, accountSession(true)));
  await page.route("**/api/v1/campaigns", route => fulfillProto(route, campaigns([{ campaignId: "longest-program-search", length: 16 }])));
  await page.route("**/api/v1/leaderboard/contributions?limit=20", route => fulfillProto(route, contributionSnapshot(0, [])));
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Start run" })).toBeVisible();
  await expect(page.locator(".run-configuration-page")).toBeHidden();
  await page.getByRole("link", { name: "Run setup" }).click();
  await expect(page).toHaveURL(/\/run-configuration$/);
  await expect(page.locator("#solve-cpu-workers")).toHaveValue("auto");
  await page.locator("#solve-backend").selectOption("cpu");
  await page.locator("#solve-cpu-workers").selectOption("3");
  await page.locator("#solve-immediate-results").check();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("p18-run-configuration-v1")))).toMatchObject({
    backend: "cpu", cpuWorkers: "3", sendResultsImmediately: true,
  });
  await page.reload();
  await expect(page.locator("#solve-backend")).toHaveValue("cpu");
  await expect(page.locator("#solve-cpu-workers")).toHaveValue("3");
  await expect(page.locator("#solve-immediate-results")).toBeChecked();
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

test("Run setup exposes and restores explicit single and multicore prefix replay choices", async ({ page }) => {
  await page.route("**/api/v1/account/session", route => fulfillProto(route, accountSession(true)));
  await page.route("**/api/v1/campaigns", route => fulfillProto(route, campaigns([{ campaignId: "longest-program-search", length: 16 }])));
  await page.route("**/api/v1/leaderboard/contributions?limit=20", route => fulfillProto(route, contributionSnapshot(0, [])));
  await page.goto("/run-configuration");
  await expect(page.locator('#solve-backend option[value="prefix-replay-single"]')).toHaveText("Prefix replay · 1 worker");
  await expect(page.locator('#solve-backend option[value="prefix-replay-multicore"]')).toHaveText("Prefix replay · multicore");
  await page.locator("#solve-cpu-workers").selectOption("3");
  await page.locator("#solve-backend").selectOption("prefix-replay-multicore");
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("p18-run-configuration-v1")))).toMatchObject({
    backend: "prefix-replay-multicore", cpuWorkers: "3",
  });
  await page.reload();
  await expect(page.locator("#solve-backend")).toHaveValue("prefix-replay-multicore");
  await expect(page.locator("#solve-cpu-workers")).toHaveValue("3");
});

test("prefix replay preflight calibrates the selected block size and describes only that backend", async ({ page }) => {
  await page.addInitScript(() => {
    window.__prefixCalibrationBlock = null;
    const NativeWorker = window.Worker;
    window.Worker = function(url, options) {
      if (String(url).includes("prefix-replay-worker.js")) return {
        postMessage(message) {
          window.__prefixCalibrationBlock = message.block;
          setTimeout(() => this.onmessage?.({ data: { taskId: message.taskId,
            candidateCount: String(1n << BigInt(4 * message.block.freeSuffixNibbles)), elapsedMs: 1 } }), 1_500);
        },
        terminate() {},
      };
      return new NativeWorker(url, options);
    };
  });
  await page.goto("/");
  await page.locator("#solve-backend").waitFor({ state: "attached" });
  await page.evaluate(() => {
    let resolve, reject;
    window.__preflightPromise = new Promise((accept, decline) => { resolve = accept; reject = decline; });
    window.__preflightPromise.catch(() => {});
    window.dispatchEvent(new CustomEvent("p18:run-preflight", { detail: {
      backend: "prefix-replay-single", cpuWorkers: "auto", speedTest: null,
      planOptions: { leaseDurationMs: 86_400_000, configuredMaximum: 1, remainingRanges: 1 }, resolve, reject,
    } }));
  });
  const dialog = page.getByRole("dialog", { name: "Calibrating prefix replay" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("We calibrate the selected prefix replay WASM workers");
  await expect(dialog).not.toContainText("We test the available CPU and WebGPU evaluators");
  await expect.poll(() => page.evaluate(() => window.__prefixCalibrationBlock?.freeSuffixNibbles)).toBe(6);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.locator("[role=dialog]")).toHaveCount(0);
});

test("scheduled run options show, save, and restore selected days, hours, and local time zone", async ({ page }) => {
  await page.route("**/api/v1/account/session", route => fulfillProto(route, accountSession(true)));
  await page.route("**/api/v1/campaigns", route => fulfillProto(route, campaigns([{ campaignId: "longest-program-search", length: 16 }])));
  await page.route("**/api/v1/leaderboard/contributions?limit=20", route => fulfillProto(route, contributionSnapshot(0, [])));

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
  await page.addInitScript(() => {
    localStorage.setItem("p18-run-configuration-v1", JSON.stringify({
      mode: "manual", backend: "cpu", cpuWorkers: "2", intensity: "balanced", unitSize: "10",
    }));
    const NativeWorker = window.Worker;
    window.Worker = class {
      constructor(...args) { this.worker = new NativeWorker(...args); }
      set onmessage(handler) { this.worker.onmessage = handler; }
      get onmessage() { return this.worker.onmessage; }
      set onerror(handler) { this.worker.onerror = handler; }
      get onerror() { return this.worker.onerror; }
      postMessage(message) {
        if (message.type === "solve-unit") {
          const { assignment } = message;
          const width = (BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId)).toString();
          setTimeout(() => this.onmessage?.({ data: { type: "solve-result", poolProtocolVersion: message.poolProtocolVersion,
            chunkId: message.chunkId, chunkInterval: assignment.interval, result: {
            protocolVersion: 3, kind: "unit-result", jobId: assignment.jobId, campaignId: assignment.campaignId,
            leaseGeneration: assignment.lease.generation, evaluator: assignment.evaluator,
            outcomes: { halted: "0", cycled: "0", pruned: width, errors: "0" }, winnersByLength: {},
          } } }), 0);
          return;
        }
        if (message.type !== "search") return this.worker.postMessage(message);
        const rate = message.backend === "webgpu" ? 500_000_000 : message.range ? 2_000_000_000_000 : 1_000_000_000_000;
        const elapsedSeconds = message.length === 1 ? 1 : 30;
        setTimeout(() => this.onmessage?.({ data: { type: "search-result", result: {
          backend: message.backend === "webgpu" ? "webgpu" : "wasm-cpu-packed-aggregate",
          candidateIdsPerSecond: rate, elapsedSeconds, candidateIdsVisited: rate * elapsedSeconds,
        } } }), 0);
      }
      terminate() { this.worker.terminate(); }
    };
  });
  await page.route("**/api/v1/account/session", route => fulfillProto(route, accountSession(true)));
  await page.route("**/api/v1/campaigns", route => fulfillProto(route, campaigns([{ campaignId: "longest-program-search", length: 16 }])));
  await page.route("**/api/v1/leaderboard/contributions?limit=20", route => fulfillProto(route, contributionSnapshot(0, [])));
  await page.route("**/api/v1/config", route => fulfillProto(route, config(2_592_000_000)));
  await page.route("**/api/v1/campaigns/longest-program-search", route => fulfillProto(route, new runsProtobuf.ReadAccountCampaignResponse()));
  await page.route("**/api/v1/campaigns/longest-program-search/leases", route => {
    if (leased) return fulfillProto(route, leaseResponse(false));
    leased = true;
    return fulfillProto(route, leaseResponse(true));
  });
  await page.route("**/api/v1/campaigns/longest-program-search/results:batch", async route => {
    const batch = runsProtobuf.SubmitCandidateRangeBatchRequest.deserializeBinary(route.request().postDataBuffer());
    const payload = batch.getSubmissionsList()[0].toObject();
    submitted = payload;
    const receipt = new runsProtobuf.SubmissionReceipt()
      .setState(runsProtobuf.SubmissionState.SUBMISSION_STATE_RECEIVED)
      .setValidation(runsProtobuf.SubmissionValidation.SUBMISSION_VALIDATION_PENDING)
      .setSubmissionId(payload.submissionId).setJobId(payload.assignment.jobId)
      .setReceivedAtMs("0").setResult(batch.getSubmissionsList()[0].getResult());
    const outcome = new runsProtobuf.CandidateRangeSubmissionOutcome().setSubmissionId(payload.submissionId)
      .setStatus(runsProtobuf.BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_ACCEPTED).setReceipt(receipt);
    const response = new runsProtobuf.SubmitCandidateRangeBatchResponse().setOutcomesList([outcome]);
    return fulfillProto(route, response, 202);
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Start run" }).click();
  await expect(page.getByRole("dialog", { name: "Your run is ready" })).toBeVisible({ timeout: 20_000 });
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect.poll(() => submitted, { timeout: 15_000 }).not.toBeUndefined();
  expect(submitted.result).not.toHaveProperty("interval");
  expect(BigInt(submitted.result.outcomes.halted) + BigInt(submitted.result.outcomes.cycled) +
    BigInt(submitted.result.outcomes.pruned) + BigInt(submitted.result.outcomes.errors)).toBe(68_719_476_736n);
  await expect(page.locator("#solve-backend-status")).toContainText("multicore WASM CPU (2 workers)");
});

test("scheduled run does not request work outside its selected window", async ({ page }) => {
  const runRequests = [];
  await page.route("**/api/v1/account/session", route => fulfillProto(route, accountSession(true)));
  await page.route("**/api/v1/campaigns", route => fulfillProto(route, campaigns([{ campaignId: "longest-program-search", length: 16 }])));
  await page.route("**/api/v1/leaderboard/contributions?limit=20", route => fulfillProto(route, contributionSnapshot(0, [])));
  await page.route("**/api/v1/campaigns/*/leases", route => { runRequests.push(route.request().method()); return fulfillProto(route, leaseResponse(false)); });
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
  await expect(page.locator("#solve-output")).toContainText("Waiting for the next scheduled window");
  expect(runRequests).toEqual([]);
  await expect(page.locator("#solve-unit")).toHaveText(/Cancel schedule/);
});

test("account sign-in starts OAuth without a guest identity", async ({ page }) => {
  const requestOrder = [];
  await page.route("**/api/v1/account/session", route => fulfillProto(route, accountSession(false), 401));
  await page.route("**/api/v1/campaigns", route => fulfillProto(route, campaigns([{ campaignId: "longest-program-search", length: 16 }])));
  await page.route("**/api/v1/leaderboard/contributions?limit=20", route => fulfillProto(route, contributionSnapshot(0, [])));
  await page.route("**/api/account/google/start", route => {
    requestOrder.push("oauth-start");
    return route.fulfill({ status: 200, contentType: "text/plain", body: "OAuth flow started" });
  });
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in / create account", exact: true }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.getByRole("button", { name: "Continue with Google" }).click();
  await expect.poll(() => requestOrder).toEqual(["oauth-start"]);
});

test("development magic-link login does not provision a guest session", async ({ page }) => {
  let guestSessionRequests = 0;
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith("/api/v1/guest-session")) guestSessionRequests++;
  });
  await page.route("**/api/v1/account/session", route => fulfillProto(route,
    accountSession(false).setEmailAuthEnabled(true).setDevMagicLinksEnabled(true), 401));
  await page.route("**/api/v1/dev/magic-link", route => fulfillProto(route,
    new DevMagicLinkResponse().setUrl("/api/auth/magic-link/verify?token=test-token")));

  await page.goto("/login");
  await expect(page.getByRole("heading", { name: "Development quick login" })).toBeVisible();
  await page.getByLabel("Test user").selectOption("returning-volunteer@example.test");
  await page.getByRole("button", { name: "Get magic link" }).click();
  await expect(page.getByRole("link", { name: "Open magic link for Returning Volunteer" })).toBeVisible();
  expect(guestSessionRequests).toBe(0);
});

test("service failures preserve sign-in access and expose retryable states", async ({ page }) => {
  await page.route("**/api/v1/account/session", route => fulfillProto(route, accountSession(false), 401));
  await page.route("**/api/v1/campaigns", route => fulfillProto(route, runApiError("offline"), 503));
  await page.route("**/api/v1/leaderboard/contributions?limit=20", route => fulfillProto(route, runApiError("offline"), 503));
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
