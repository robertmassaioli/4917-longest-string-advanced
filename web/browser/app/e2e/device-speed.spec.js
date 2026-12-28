import { expect, test } from "@playwright/test";
import { AccountSessionResponse, Campaign, CampaignListResponse, ConfigurationResponse, ContributionLeaderboardResponse, runsProtobuf } from "../../protobuf-api.js";

const fulfillProto = (route, message, status = 200) => route.fulfill({ status, contentType: "application/protobuf",
  body: Buffer.from(message.serializeBinary()) });

test("live run keeps the screen awake and releases the lock when stopped", async ({ page }) => {
  await page.addInitScript(() => {
    window.__wakeLockStats = { requests: 0, releases: 0, held: 0, heldDuringRun: false };
    Object.defineProperty(navigator, "wakeLock", { configurable: true, value: {
      request: async () => {
        const stats = window.__wakeLockStats;
        stats.requests++;
        stats.held++;
        return { addEventListener() {}, release: async () => { stats.releases++; stats.held--; } };
      },
    } });
    localStorage.setItem("p18-run-configuration-v1", JSON.stringify({ mode: "manual", backend: "cpu", cpuWorkers: "1", intensity: "balanced" }));
    localStorage.setItem("p18-last-speed-test-v6", JSON.stringify({ recommendedBackend: "cpu", fastestCpuBackend: "cpu",
      cpuWorkers: 1, cpu: { rate: 100_000_000, elapsedSeconds: 30 } }));
    window.Worker = class {
      postMessage(message) {
        if (message.type === "solve-unit") {
          window.__wakeLockStats.heldDuringRun = window.__wakeLockStats.held > 0;
          this.onmessage?.({ data: { type: "solve-progress", completed: "0", total: "68719476736", backend: "cpu", phase: "searching" } });
        } else if (message.type === "cancel") {
          setTimeout(() => this.onmessage?.({ data: { type: "solve-cancelled" } }), 0);
        }
      }
      terminate() {}
    };
  });
  await page.route("**/api/v1/account/session", route => fulfillProto(route, new AccountSessionResponse()
    .setAuthenticated(true).setRobohashId("00000000-0000-4000-8000-000000000001")));
  await page.route("**/api/v1/campaigns", route => {
    const value = new CampaignListResponse().setItemsList([new Campaign().setCampaignId("longest-program-search").setLength(16)]);
    return fulfillProto(route, value);
  });
  await page.route("**/api/v1/leaderboard/contributions?limit=20", route => fulfillProto(route,
    new ContributionLeaderboardResponse().setRefreshedAtMs("0")));
  await page.route("**/api/v1/config", route => fulfillProto(route, new ConfigurationResponse().setMaxLeaseDurationMs("86400000")));
  await page.route("**/api/v1/campaigns/longest-program-search", route => fulfillProto(route,
    new runsProtobuf.ReadAccountCampaignResponse()));
  await page.route("**/api/v1/campaigns/longest-program-search/leases", route => {
    const assignment = new runsProtobuf.AssignedCandidateRange().setJobId("00000000-0000-4000-8000-000000000001")
      .setCampaignId("longest-program-search").setPrefix("0000000")
      .setLease(new runsProtobuf.LeaseMetadata().setGeneration("1").setToken("test-token")
        .setExpiresAtMs(String(Date.now() + 60 * 60 * 1000)))
      .setEvaluator(new runsProtobuf.EvaluatorIdentity().setSemanticsRevision("test-v1").setBuildId("test-build"));
    return fulfillProto(route, new runsProtobuf.LeaseCandidateRangesResponse()
      .setOutcome(runsProtobuf.LeaseOutcome.LEASE_OUTCOME_LEASED).setAssignmentsList([assignment]));
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Start run" }).click();
  await expect(page.getByRole("dialog", { name: "Your run is ready" })).toBeVisible();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page).toHaveURL(/\/live-run$/);
  await expect(page.getByLabel("Current candidate range progress")).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__wakeLockStats.held)).toBe(1);
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.getByText("Stopped", { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__wakeLockStats.releases)).toBe(1);
  expect(await page.evaluate(() => window.__wakeLockStats)).toMatchObject({ requests: 1, releases: 1, held: 0, heldDuringRun: true });
});

test("speed results show the measured average, not the last live reading", async ({ page }) => {
  await page.addInitScript(() => {
    const spike = [{ elapsedSeconds: 29.9, candidatesPerSecond: 210_000_000 }, { elapsedSeconds: 30, candidatesPerSecond: 3_680_481_367 }];
    localStorage.setItem("p18-last-speed-test-v6", JSON.stringify({ recommendedBackend: "gpu", fastestCpuBackend: "cpu-multicore", cpuWorkers: 8,
      gpu: { rate: 230_000_000, elapsedSeconds: 30, history: spike }, cpu: { rate: 25_000_000, elapsedSeconds: 10, history: spike },
      cpuMulticore: { rate: 170_000_000, elapsedSeconds: 30, history: spike } }));
  });
  await page.goto("/device");
  const phases = page.getByLabel("Speed test phases and controls");
  await expect(phases).toContainText("230,000,000 candidates/s average");
  await expect(phases).toContainText("25,000,000 candidates/s average");
  await expect(phases).toContainText("170,000,000 candidates/s average");
  await expect(page.locator(".speed-rate-chart figcaption")).toContainText(["230.0M candidates/s average", "25.0M candidates/s average", "170.0M candidates/s average"]);
  await expect(phases).not.toContainText("3,680,481,367");
});
