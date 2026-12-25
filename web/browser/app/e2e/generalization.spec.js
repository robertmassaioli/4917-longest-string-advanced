import { expect, test } from "@playwright/test";
import { encodeProgramId } from "../../candidate-range.js";

const sampleProgram = [1, 8, 10, 14, 4, 1, 15, ...Array(9).fill(0)];

test("generalizes the built-in program and renders its memory map", async ({ page }) => {
  const pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));

  await page.goto("/generalize");
  await expect(page.getByRole("heading", { name: "Generalize a program" })).toBeVisible();
  await page.getByRole("button", { name: "Run & generalize" }).click();

  const results = page.locator(".generalization-results");
  await expect(results).toBeVisible();
  await expect(results.getByRole("heading", { name: "Halted" })).toBeVisible();
  await expect(results.locator(".generalization-memory .generalization-cell")).toHaveCount(16);
  await expect(results.locator(".generalization-pattern")).toContainText("[A–F]");
  await expect(results.locator(".generalization-pattern")).toContainText("*");
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test("generalizes a candidate entered by decimal ID", async ({ page }) => {
  const candidateId = encodeProgramId(sampleProgram, 16);
  await page.goto("/generalize");
  await page.getByRole("radio", { name: "Candidate ID" }).check();
  await page.getByLabel("Candidate ID (decimal)").fill(candidateId);
  await page.getByRole("button", { name: "Run & generalize" }).click();

  const results = page.locator(".generalization-results");
  await expect(results).toBeVisible();
  await expect(results).toContainText(candidateId);
  await expect(results.getByRole("heading", { name: "Halted" })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("reports a declared-length mismatch without starting the evaluator", async ({ page }) => {
  await page.goto("/generalize");
  await page.getByLabel("Program nibbles (hexadecimal)").fill("1 8");
  await page.getByRole("button", { name: "Run & generalize" }).click();

  await expect(page.getByRole("alert")).toContainText("The declared length is 16, but the program contains 2 nibbles.");
  await expect(page.locator(".generalization-results")).toHaveCount(0);
});

test("shows which operations can replace each other on an unused register", async ({ page }) => {
  await page.goto("/generalize");
  await page.getByLabel("Program nibbles (hexadecimal)").fill("3 8 1 0");
  await page.locator(".generalization-length select").selectOption("4");
  await page.getByRole("button", { name: "Run & generalize" }).click();

  const results = page.locator(".generalization-results");
  await expect(results.locator(".generalization-pattern")).toHaveText("[1–7] 8 [0–9] 0 0 0 0 0 0 0 0 0 0 0 0 0");
  await expect(results).toContainText("70 represented candidates");
  await expect(results.getByLabel(/^Cell 0: interchangeable operations 1–7/)).toBeVisible();
  await expect(results.locator(".generalization-spot-checks li")).toHaveCount(3);
  await expect(results.locator(".generalization-spot-checks")).not.toContainText("Different result");
});
