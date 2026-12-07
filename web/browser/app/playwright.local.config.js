import { defineConfig } from "@playwright/test";

const baseURL = process.env.P18_E2E_BASE_URL ?? process.env.P18_PUBLIC_ORIGIN;
if (!baseURL) throw new Error("Set P18_E2E_BASE_URL to the running local service origin (for example, your ngrok HTTPS URL).");

export default defineConfig({
  testDir: "./e2e-local",
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  timeout: 120_000,
  expect: { timeout: 15_000 },
  use: { baseURL, browserName: "chromium", headless: true },
});
