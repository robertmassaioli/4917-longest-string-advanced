import { expect, test } from "@playwright/test";

test("guest can load, step and inspect a custom program and local debug history", async ({ page }) => {
  await page.route("**/api/account/session", route => route.fulfill({ status: 401, contentType: "application/json", body: "{}" }));
  await page.route("**/api/campaigns", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [] }) }));
  await page.route("**/api/leaderboard/contributions?limit=20", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ refreshedAtMs: 0, rows: [] }) }));
  await page.route("**/api/leaderboard/winners?limit=20", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ refreshedAtMs: 1, rows: [{ alias: "MintFox", contributionRank: 1, programLength: 4, program: "8F30", candidateId: "4", outputLength: "18", semanticsRevision: "sem-v1", candidateRange: { startId: "0", endId: "16" } }] }) }));
  await page.goto("/emulator");
  await expect(page.getByRole("heading", { name: "Program emulator" })).toBeVisible();
  await page.getByText("Load example", { exact: true }).click();
  await page.getByRole("button", { name: /MintFox \(rank 1\)/ }).click();
  await expect(page.getByText(/Public leaderboard · 4 nibbles · score 18 · MintFox · range 0–16/)).toBeVisible();
  await page.getByLabel("Program nibbles").fill("8f 30");
  await expect(page.getByText("4 nibbles · 8F30")).toBeVisible();
  await page.getByRole("button", { name: "Load program" }).click();
  await page.getByRole("button", { name: "Step", exact: true }).click();
  await expect(page.getByRole("button", { name: /Step 1 · @00 · OUTPUT/ })).toContainText("output 2 chars");
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("p18-debugged-programs-v1"))?.[0]?.nibbles)).toBe("8F30");
  await page.getByRole("button", { name: /Output \(1\)/ }).click();
  await expect(page.getByText("15", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Step", exact: true }).click();
  await page.getByRole("button", { name: "Step", exact: true }).click();
  await expect(page.getByText("halted", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: /Full trace/ }).click();
  await page.getByRole("button", { name: /Initial state/ }).click();
  await expect(page.getByRole("heading", { name: "Memory inspector" })).toBeVisible();
  await page.getByLabel("Program nibbles").fill("D0");
  await page.getByRole("button", { name: "Load program" }).click();
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.getByText("cycled", { exact: true })).toBeVisible();
});

test("personal winner examples are fetched only for a signed-in account", async ({ page }) => {
  let personalReads=0;
  await page.route("**/api/account/session", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ authenticated: true }) }));
  await page.route("**/api/campaigns", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [] }) }));
  await page.route("**/api/leaderboard/contributions?limit=20", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ refreshedAtMs: 0, rows: [] }) }));
  await page.route("**/api/leaderboard/winners?limit=20", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ refreshedAtMs: 1, rows: [] }) }));
  await page.route("**/api/account/winners", route => { personalReads++; return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ rows: [{ programLength: 2, program: "8A", candidateId: "5", outputLength: "44", semanticsRevision: "sem-v1", candidateRange: { startId: "0", endId: "16" } }] }) }); });
  await page.goto("/emulator");
  await page.getByText("Load example", { exact: true }).click();
  await expect(page.getByRole("button", { name: /8A · 2 nibbles · score 44 · candidates 0–16/ })).toBeVisible();
  expect(personalReads).toBe(1);
  await page.getByRole("button", { name: /8A · 2 nibbles · score 44/ }).click();
  await expect(page.getByText(/Personal best · 2 nibbles · score 44 · range 0–16/)).toBeVisible();
});
