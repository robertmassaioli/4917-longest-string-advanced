import { defineConfig } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

const databasePath = resolve("../../local/data", `e2e-${randomUUID()}.sqlite`);
mkdirSync(resolve("../../local/data"), { recursive: true });

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  grepInvert: /@webgpu/,
  reporter: "list",
  timeout: 30_000,
  use: {
    baseURL: "http://127.0.0.1:8000",
    browserName: "chromium",
    headless: true,
    trace: "retain-on-failure",
  },
  webServer: {
    command: "node --experimental-strip-types ../../local/start.ts",
    url: "http://127.0.0.1:8000/index.html",
    reuseExistingServer: false,
    timeout: 30_000,
    env: { P18_DATABASE_PATH: databasePath, P18_PORT: "8000", P18_LEASE_DURATION_MS: "900", P18_LEASE_RENEWAL_INTERVAL_MS: "150" },
  },
});
