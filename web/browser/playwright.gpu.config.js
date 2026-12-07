import { defineConfig } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

const databasePath = resolve("../local/data", `e2e-gpu-${randomUUID()}.sqlite`);
mkdirSync(resolve("../local/data"), { recursive: true });
const port = process.env.P18_TEST_PORT ?? "8000";

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  reporter: "list",
  timeout: 60_000,
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    browserName: "chromium",
    headless: true,
    launchOptions: { args: ["--enable-unsafe-webgpu", "--use-angle=metal"] },
    trace: "retain-on-failure",
  },
  webServer: {
    command: "node --experimental-strip-types ../local/src/server/start.ts",
    url: `http://127.0.0.1:${port}/index.html`,
    reuseExistingServer: false,
    timeout: 30_000,
    env: { P18_DATABASE_PATH: databasePath, P18_PORT: port },
  },
});
