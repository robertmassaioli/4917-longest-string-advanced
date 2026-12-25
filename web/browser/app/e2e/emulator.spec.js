import { expect, test } from "@playwright/test";
import { AccountSessionResponse, ApiError, CampaignListResponse, CandidateRange, ContributionLeaderboardResponse, PersonalWinnersResponse,
  ValidatedWinner, WinnerLeaderboardResponse } from "../../protobuf-api.js";

const bytes = message => Buffer.from(message.serializeBinary());
const fulfillProto = (route, message, status = 200) => route.fulfill({ status, contentType: "application/protobuf", body: bytes(message) });
const accountSession = authenticated => new AccountSessionResponse().setAuthenticated(authenticated);
const campaignList = () => new CampaignListResponse();
const contributions = refreshedAtMs => new ContributionLeaderboardResponse().setRefreshedAtMs(String(refreshedAtMs));
const apiError = message => new ApiError().setMessage(message);
const winner = value => {
  const row = new ValidatedWinner().setProgramLength(value.programLength).setProgram(value.program)
    .setCandidateId(value.candidateId).setOutputLength(value.outputLength).setSemanticsRevision(value.semanticsRevision)
    .setCandidateRange(new CandidateRange().setStartId(value.candidateRange.startId).setEndId(value.candidateRange.endId));
  if (value.alias !== undefined) row.setAlias(value.alias).setAliasSelected(value.aliasSelected)
    .setRobohashId(value.robohashId).setContributionRank(value.contributionRank);
  return row;
};
const winnerList = (Type, refreshedAtMs, rows) => {
  const message = Type === WinnerLeaderboardResponse ? new Type().setRefreshedAtMs(String(refreshedAtMs)) : new Type();
  message.setRowsList(rows.map(winner));
  return message;
};

test("guest can load, step and inspect a custom program and local debug history", async ({ page }) => {
  await page.route("**/api/v1/account/session", route => fulfillProto(route, accountSession(false), 401));
  await page.route("**/api/v1/campaigns", route => fulfillProto(route, campaignList()));
  await page.route("**/api/v1/leaderboard/contributions?limit=20", route => fulfillProto(route, contributions(0)));
  await page.route("**/api/v1/leaderboard/winners?limit=20", route => fulfillProto(route, winnerList(WinnerLeaderboardResponse, 1, [{ alias: "MintFox", aliasSelected: true, robohashId: "00000000-0000-4000-8000-000000000001", contributionRank: 1, programLength: 4, program: "8F30", candidateId: "4", outputLength: "18", semanticsRevision: "sem-v1", candidateRange: { startId: "0", endId: "16" } }])));
  await page.goto("/emulator");
  await expect(page.getByRole("heading", { name: "Program emulator" })).toBeVisible();
  await page.getByText("Load example", { exact: true }).click();
  await page.getByRole("button", { name: /MintFox \(rank 1\)/ }).click();
  await expect(page.getByText(/Public leaderboard · 4 nibbles · score 18 · MintFox · range 0–16/)).toBeVisible();
  await page.getByLabel("Program nibbles").fill("8f 30");
  await expect(page.getByText("4 nibbles · 8F30")).toBeVisible();
  await page.getByRole("button", { name: "Load program" }).click();
  await page.getByRole("button", { name: "Step", exact: true }).click();
  await expect(page.getByRole("button", { name: /Step 01: OUTPUT at 00/ })).toContainText("2 chars");
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("p18-debugged-programs-v1"))?.[0]?.nibbles)).toBe("8F30");
  await page.getByRole("button", { name: /Output \(1\)/ }).click();
  await expect(page.getByText("15", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Step", exact: true }).click();
  await page.getByRole("button", { name: "Step", exact: true }).click();
  await expect(page.getByText("halted", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: /Full trace/ }).click();
  await page.getByRole("button", { name: /Initial state/ }).click();
  await expect(page.getByRole("heading", { name: "Memory inspector" })).toBeVisible();
  await page.locator(".emulator-history").getByRole("button", { name: /8F30 · 4 nibbles/ }).click();
  await expect(page.getByLabel("Program nibbles")).toHaveValue("8F30");
  await expect(page.getByRole("button", { name: /Full trace \(0\)/ })).toBeVisible();
  await page.getByLabel("Program nibbles").fill("D0");
  await page.getByRole("button", { name: "Load program" }).click();
  await page.getByRole("button", { name: "Step", exact: true }).click();
  await expect(page.locator('.trace-table [data-cycle-state="0"]')).toHaveClass(/cycle-tortoise/);
  await expect(page.locator('.trace-table [data-cycle-state="1"]')).toHaveClass(/cycle-hare/);
  await expect(page.locator(".cycle-watch")).toContainText("TortoiseState #0 · PC 00");
  await expect(page.locator(".cycle-watch")).toContainText("HareState #1 · PC 00");
  await page.getByRole("button", { name: "Step", exact: true }).click();
  await expect(page.getByText("cycled", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Cycle detected" })).toBeVisible();
  await expect(page.locator(".cycle-detection")).toContainText("Tortoise · state #1");
  await expect(page.locator(".cycle-detection")).toContainText("Hare · state #2");
  await expect(page.locator(".trace-table .cycle-match")).toHaveCount(2);
  await expect(page.locator('.trace-table [data-cycle-state="1"].cycle-match')).toBeVisible();
  await expect(page.locator('.trace-table [data-cycle-state="2"].cycle-match')).toBeVisible();
  await expect(page.locator(".trace-table [data-cycle-state='1'].cycle-match")).toHaveCSS("background-color", "rgb(90, 23, 27)");
  await expect(page.locator(".cycle-state").nth(0)).toContainText("PC 00 · R0 00 · R1 00");
  await expect(page.locator(".cycle-state").nth(1)).toContainText("PC 00 · R0 00 · R1 00");
});

test("personal winner examples are fetched only for a signed-in account", async ({ page }) => {
  let personalReads=0;
  await page.route("**/api/v1/account/session", route => fulfillProto(route, accountSession(true)));
  await page.route("**/api/v1/campaigns", route => fulfillProto(route, campaignList()));
  await page.route("**/api/v1/leaderboard/contributions?limit=20", route => fulfillProto(route, contributions(0)));
  await page.route("**/api/v1/leaderboard/winners?limit=20", route => fulfillProto(route, winnerList(WinnerLeaderboardResponse, 1, [])));
  await page.route("**/api/v1/account/winners", route => { personalReads++; return fulfillProto(route, winnerList(PersonalWinnersResponse, 0, [{ programLength: 2, program: "8A", candidateId: "5", outputLength: "44", semanticsRevision: "sem-v1", candidateRange: { startId: "0", endId: "16" } }])); });
  await page.goto("/emulator");
  await page.getByText("Load example", { exact: true }).click();
  await expect(page.getByRole("button", { name: /8A · 2 nibbles · score 44 · candidates 0–16/ })).toBeVisible();
  expect(personalReads).toBe(1);
  await page.getByRole("button", { name: /8A · 2 nibbles · score 44/ }).click();
  await expect(page.getByText(/Personal best · 2 nibbles · score 44 · range 0–16/)).toBeVisible();
});

test("custom input validates nibbles and keeps only the latest 100 debugged programs", async ({ page }) => {
  await page.addInitScript(() => {
    const old = Array.from({ length: 100 }, (_, i) => ({
      version: 1, length: 2, nibbles: i.toString(16).padStart(2, "0").toUpperCase(), lastDebugged: 100 - i,
    }));
    localStorage.setItem("p18-debugged-programs-v1", JSON.stringify(old));
  });
  await page.route("**/api/v1/account/session", route => fulfillProto(route, accountSession(false), 401));
  await page.route("**/api/v1/campaigns", route => fulfillProto(route, campaignList()));
  await page.route("**/api/v1/leaderboard/contributions?limit=20", route => fulfillProto(route, contributions(0)));
  await page.route("**/api/v1/leaderboard/winners?limit=20", route => fulfillProto(route, winnerList(WinnerLeaderboardResponse, 0, [])));

  await page.goto("/emulator");
  await expect(page.getByRole("alert")).toHaveCount(0);
  const program = page.getByLabel("Program nibbles");
  await program.fill("8G");
  await expect(page.getByRole("alert")).toContainText("hexadecimal nibbles");
  await expect(page.getByRole("button", { name: "Load program" })).toBeDisabled();
  await program.fill("1234567890ABCDEF0");
  await expect(page.getByRole("alert")).toContainText("between 1 and 16");
  await expect(page.getByRole("button", { name: "Load program" })).toBeDisabled();
  await program.fill("1, 8, 10, 14, 4, 2, 4, 15");
  await expect(page.getByText("8 nibbles · 18AE424F")).toBeVisible();
  await page.getByRole("button", { name: "Load program" }).click();
  await expect(page.getByText("Custom program · 8 nibbles")).toBeVisible();
  await program.fill("8f 30");
  await expect(page.getByText("4 nibbles · 8F30")).toBeVisible();
  await page.getByRole("button", { name: "Load program" }).click();
  await page.getByRole("button", { name: "Step", exact: true }).click();
  await expect.poll(() => page.evaluate(() => {
    const rows = JSON.parse(localStorage.getItem("p18-debugged-programs-v1"));
    return { count: rows.length, newest: rows[0].nibbles, oldest: rows.at(-1).nibbles };
  })).toEqual({ count: 100, newest: "8F30", oldest: "62" });
  await page.getByRole("button", { name: "Remove 8F30 from history" }).click();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("p18-debugged-programs-v1")).length)).toBe(99);
  await page.getByRole("button", { name: "Clear history" }).click();
  await expect(page.getByText("No programs debugged yet.")).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("p18-debugged-programs-v1"))).toBeNull();
});

test("run, pause, and reset controls preserve a responsive emulator state", async ({ page }) => {
  await page.addInitScript(() => {
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      set onmessage(handler) {
        super.onmessage = event => setTimeout(() => handler.call(this, event), 100);
      }
      get onmessage() { return super.onmessage; }
    };
  });
  await page.route("**/api/v1/account/session", route => fulfillProto(route, accountSession(false), 401));
  await page.route("**/api/v1/campaigns", route => fulfillProto(route, campaignList()));
  await page.route("**/api/v1/leaderboard/contributions?limit=20", route => fulfillProto(route, contributions(0)));
  await page.route("**/api/v1/leaderboard/winners?limit=20", route => fulfillProto(route, winnerList(WinnerLeaderboardResponse, 0, [])));
  await page.goto("/emulator");
  await page.getByLabel("Program nibbles").fill("3D00");
  await page.getByRole("button", { name: "Load program" }).click();
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.locator(".emulator-controls [role=status]")).toHaveText("Running");
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(page.getByRole("button", { name: "Step", exact: true })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeDisabled();
  await page.waitForTimeout(250); // Let the one in-flight worker response finish after pause.
  const pausedTraceLength = await page.locator(".emulator-trace-row").count();
  await page.waitForTimeout(300);
  await expect(page.locator(".emulator-trace-row")).toHaveCount(pausedTraceLength);
  await page.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(page.locator(".emulator-registers strong").nth(0)).toHaveText("00");
  await expect(page.locator(".emulator-registers strong").nth(1)).toHaveText("0");
  await expect(page.getByRole("button", { name: /Full trace \(0\)/ })).toBeVisible();
});

test("emulator inspector and trace text meet WCAG AA contrast", async ({ page }) => {
  await page.route("**/api/v1/account/session", route => fulfillProto(route, accountSession(false), 401));
  await page.route("**/api/v1/campaigns", route => fulfillProto(route, campaignList()));
  await page.route("**/api/v1/leaderboard/contributions?limit=20", route => fulfillProto(route, contributions(0)));
  await page.route("**/api/v1/leaderboard/winners?limit=20", route => fulfillProto(route, winnerList(WinnerLeaderboardResponse, 0, [])));
  await page.goto("/emulator");
  await page.getByLabel("Program nibbles").fill("38F0");
  await page.getByRole("button", { name: "Load program" }).click();
  await page.getByRole("button", { name: "Step", exact: true }).click();
  await expect(page.locator(".emulator-trace-row")).toHaveCount(2);
  await expect(page.locator(".emulator-memory div.active")).toHaveCount(1);
  await expect(page.locator(".emulator-memory div.operand")).toHaveCount(1);
  const readContrastSample = selector => page.locator(selector).first().evaluate((element, selector) => {
    const alpha = color => {
      const match = color.match(/rgba?\(([^)]+)\)/);
      if (!match) return 0;
      const parts = match[1].split(/[\s,\/]+/).filter(Boolean);
      return parts.length === 4 ? Number(parts[3]) : 1;
    };
    let background = "rgb(7, 28, 34)";
    for (let node = element; node; node = node.parentElement) {
      const color = getComputedStyle(node).backgroundColor;
      if (alpha(color) > 0) { background = color; break; }
    }
    return { selector, foreground: getComputedStyle(element).color, background };
  }, selector);
  const memorySamples = await Promise.all([
    ".emulator-editor label", ".emulator-editor textarea",
    ".emulator-registers div small", ".emulator-registers div strong",
    ".emulator-memory div small", ".emulator-memory div strong",
    ".emulator-memory div.active strong", ".emulator-memory div.operand strong",
  ].map(readContrastSample));
  await page.getByRole("button", { name: "Step", exact: true }).click();
  await expect(page.locator(".emulator-trace-row")).toHaveCount(3);
  const contrastSamples = [...memorySamples, ...await Promise.all([
    ".trace-table td", ".trace-instruction", ".trace-unchanged",
    ".trace-before", ".trace-after", ".trace-pc.advance-two", ".trace-output",
  ].map(readContrastSample))];
  const results = contrastSamples.map(sample => {
    const luminance = color => {
      const [r, g, b] = color.match(/[\d.]+/g).slice(0, 3).map(Number).map(value => value / 255).map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const values = [luminance(sample.foreground), luminance(sample.background)].sort((a, b) => b - a);
    return { selector: sample.selector, ratio: (values[0] + 0.05) / (values[1] + 0.05) };
  });
  for (const [index, result] of results.entries()) expect(result.ratio, `${result.selector} contrast ratio (${contrastSamples[index].foreground} on ${contrastSamples[index].background})`).toBeGreaterThanOrEqual(4.5);
});

test("emulator inspector stays usable on a narrow mobile viewport", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/v1/account/session", route => fulfillProto(route, accountSession(false), 401));
  await page.route("**/api/v1/campaigns", route => fulfillProto(route, campaignList()));
  await page.route("**/api/v1/leaderboard/contributions?limit=20", route => fulfillProto(route, contributions(0)));
  await page.route("**/api/v1/leaderboard/winners?limit=20", route => fulfillProto(route, winnerList(WinnerLeaderboardResponse, 0, [])));
  await page.goto("/emulator");
  await page.getByLabel("Program nibbles").fill("38F0");
  await page.getByRole("button", { name: "Load program" }).click();
  await expect(page.getByRole("heading", { name: "Memory inspector" })).toBeVisible();
  await expect(page.locator(".emulator-memory div")).toHaveCount(16);
  const dimensions = await page.locator(".emulator-page").evaluate(element => ({ scroll: element.scrollWidth, client: element.clientWidth }));
  expect(dimensions.scroll).toBeLessThanOrEqual(dimensions.client + 1);
});

test("trace selection explains PC advances and jumps and restores the matching machine snapshot", async ({ page }) => {
  await page.route("**/api/v1/account/session", route => fulfillProto(route, accountSession(false), 401));
  await page.route("**/api/v1/campaigns", route => fulfillProto(route, campaignList()));
  await page.route("**/api/v1/leaderboard/contributions?limit=20", route => fulfillProto(route, contributions(0)));
  await page.route("**/api/v1/leaderboard/winners?limit=20", route => fulfillProto(route, winnerList(WinnerLeaderboardResponse, 0, [])));
  await page.goto("/emulator");

  await page.getByLabel("Program nibbles").fill("38F0");
  await page.getByRole("button", { name: "Load program" }).click();
  await expect(page.getByRole("columnheader", { name: "Instruction" })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: /Cumulative output length/ })).toBeVisible();
  await page.getByRole("button", { name: "Step", exact: true }).click();
  await expect(page.locator(".trace-table .trace-pc.advance-one")).toHaveText("01");
  await expect(page.getByLabel("Program counter incremented forward by one address: 0 to 1")).toHaveAttribute("title", "Program counter incremented forward by one address");
  await page.getByRole("button", { name: "Step", exact: true }).click();
  await expect(page.locator(".trace-table .trace-pc.advance-two")).toHaveText("03");
  await expect(page.getByLabel("Program counter advanced forward by two addresses: 1 to 3")).toBeVisible();

  await page.getByLabel("Program nibbles").fill("D5");
  await page.getByRole("button", { name: "Load program" }).click();
  await page.getByRole("button", { name: "Step", exact: true }).click();
  const jump = page.getByLabel("Program counter jumped to a target: 0 to 5");
  await expect(jump).toContainText("00 → 05");
  await expect(jump).toHaveCSS("color", "rgb(255, 209, 102)");
  await expect(jump.locator(".trace-before")).toHaveCSS("color", "rgb(145, 170, 165)");
  await expect(page.locator(".emulator-registers strong").first()).toHaveText("05");
  await page.getByRole("button", { name: /Initial state/ }).press("Enter");
  await expect(page.locator(".emulator-registers strong").first()).toHaveText("00");
  await page.locator(".emulator-trace-row").nth(1).click();
  await expect(page.locator(".emulator-registers strong").first()).toHaveText("05");
});

test("public and personal example errors recover through their retry controls", async ({ page }) => {
  let publicReads = 0;
  let personalReads = 0;
  await page.route("**/api/v1/account/session", route => fulfillProto(route, accountSession(true)));
  await page.route("**/api/v1/campaigns", route => fulfillProto(route, campaignList()));
  await page.route("**/api/v1/leaderboard/contributions?limit=20", route => fulfillProto(route, contributions(0)));
  await page.route("**/api/v1/leaderboard/winners?limit=20", route => {
    publicReads++;
    if (publicReads === 1) return fulfillProto(route, apiError("offline"), 500);
    return fulfillProto(route, winnerList(WinnerLeaderboardResponse, 1, [{ alias: "MintFox", aliasSelected: true, robohashId: "00000000-0000-4000-8000-000000000001", contributionRank: 1, programLength: 2, program: "8F", candidateId: "4", outputLength: "22", semanticsRevision: "sem-v1", candidateRange: { startId: "0", endId: "16" } }]));
  });
  await page.route("**/api/v1/account/winners", route => {
    personalReads++;
    if (personalReads === 1) return fulfillProto(route, apiError("offline"), 500);
    return fulfillProto(route, winnerList(PersonalWinnersResponse, 0, [{ programLength: 2, program: "9A", candidateId: "8", outputLength: "31", semanticsRevision: "sem-v1", candidateRange: { startId: "0", endId: "16" } }]));
  });
  await page.goto("/emulator");
  await page.getByText("Load example", { exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Public examples could not be loaded" })).toBeVisible();
  const examplePanel = page.locator("details");
  await examplePanel.getByRole("button", { name: "Retry" }).first().click();
  await expect(page.getByRole("button", { name: /8F · 2 nibbles · score 22 · MintFox/ })).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "personal best programs could not be loaded" })).toBeVisible();
  await examplePanel.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByRole("button", { name: /9A · 2 nibbles · score 31/ })).toBeVisible();
  expect(publicReads).toBe(2);
  expect(personalReads).toBe(2);
});

test("runs a program past 10,000 steps and can show any part of its trace", async ({ page }) => {
  await page.route("**/api/v1/account/session", route => fulfillProto(route, accountSession(false), 401));
  await page.route("**/api/v1/campaigns", route => fulfillProto(route, campaignList()));
  await page.route("**/api/v1/leaderboard/contributions?limit=20", route => fulfillProto(route, contributions(0)));
  await page.route("**/api/v1/leaderboard/winners?limit=20", route => fulfillProto(route, winnerList(WinnerLeaderboardResponse, 0, [])));
  await page.goto("/emulator");
  await page.getByLabel("Program nibbles").fill("18FE424F0925B2E2");
  await page.getByRole("button", { name: "Load program" }).click();
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.locator(".emulator-controls [role=status]")).toHaveText("halted", { timeout: 20_000 });
  await expect(page.getByRole("button", { name: "Full trace (11078)" })).toBeVisible();
  await expect(page.locator(".emulator-registers strong").nth(3)).toHaveText("2957");

  const rows = page.locator(".emulator-trace-row");
  await expect(rows).toHaveCount(500);
  await expect(rows.last()).toHaveAttribute("data-cycle-state", "11078");
  const trace = page.getByRole("group", { name: "Trace rows shown" });
  await trace.getByRole("button", { name: "Earlier" }).click();
  await expect(rows.last()).toHaveAttribute("data-cycle-state", "10578");
  await trace.getByLabel("Step").fill("1");
  await trace.getByRole("button", { name: "Go" }).click();
  await expect(rows.first()).toHaveAttribute("data-cycle-state", "0");
  await expect(page.locator('[data-cycle-state="1"]')).toHaveClass(/selected/);
  await expect(page.locator(".emulator-registers strong").first()).toHaveText("01");
});
