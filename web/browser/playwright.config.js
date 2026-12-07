import { defineConfig } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

const databasePath = resolve("../local/data", `e2e-${randomUUID()}.sqlite`);
mkdirSync(resolve("../local/data"), { recursive: true });
const port = process.env.P18_TEST_PORT ?? "8000";
const staticUiOnly = process.env.P18_STATIC_UI_TEST === "1";

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  grepInvert: /@webgpu/,
  reporter: "list",
  timeout: 30_000,
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    browserName: "chromium",
    headless: true,
    trace: "retain-on-failure",
  },
  webServer: {
    command: staticUiOnly ? `python3 -m http.server ${port} --bind 127.0.0.1` : "node --experimental-strip-types ../local/src/server/start.ts",
    url: `http://127.0.0.1:${port}/index.html`,
    reuseExistingServer: false,
    timeout: 30_000,
    env: { P18_DATABASE_PATH: databasePath, P18_PORT: port, P18_LEASE_DURATION_MS: "900", P18_LEASE_RENEWAL_INTERVAL_MS: "150" },
  },
});
