import { defineConfig } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const browserRoot = fileURLToPath(new URL(".", import.meta.url));
const appRoot = resolve(browserRoot, "app");
const localRoot = resolve(browserRoot, "../local");

const servicePort = Number(process.env.P18_TEST_PORT ?? 8000);
const appPort = Number(process.env.P18_APP_TEST_PORT ?? 4173);
for (const [variable, port] of [["P18_TEST_PORT", servicePort], ["P18_APP_TEST_PORT", appPort]]) {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError(`${variable} must be a port from 1 through 65535`);
  }
}
const serviceOrigin = `http://127.0.0.1:${servicePort}`;
const appOrigin = `http://127.0.0.1:${appPort}`;

const databasePath = resolve(localRoot, "data", `e2e-unified-${randomUUID()}.sqlite`);
mkdirSync(resolve(localRoot, "data"), { recursive: true });

const projects = [
  {
    name: "app",
    testDir: "./app/e2e",
    fullyParallel: true,
    workers: 2,
    timeout: 20_000,
    use: { baseURL: appOrigin },
  },
  {
    name: "service",
    testDir: "./e2e",
    fullyParallel: false,
    timeout: 30_000,
    grepInvert: /@webgpu/,
    use: { baseURL: serviceOrigin },
  },
  {
    name: "webgpu",
    testDir: "./e2e",
    fullyParallel: false,
    timeout: 60_000,
    grep: /@webgpu/,
    use: {
      baseURL: serviceOrigin,
      launchOptions: { args: ["--enable-unsafe-webgpu", "--use-angle=metal"] },
    },
  },
];

const liveOrigin = process.env.P18_E2E_BASE_URL ?? process.env.P18_PUBLIC_ORIGIN;
if (liveOrigin) {
  projects.push({
    name: "live-local",
    testDir: "./app/e2e-local",
    fullyParallel: false,
    workers: 1,
    timeout: 120_000,
    expect: { timeout: 15_000 },
    use: { baseURL: new URL(liveOrigin).origin },
  });
}

export default defineConfig({
  testDir: ".",
  fullyParallel: false,
  reporter: "list",
  use: {
    browserName: "chromium",
    headless: true,
    trace: "retain-on-failure",
  },
  projects,
  webServer: [
    {
      command: `cd .. && npm run build:ui && npx vite preview --config vite.config.js --host 127.0.0.1 --port ${appPort} --strictPort --bypass-lock`,
      cwd: appRoot,
      url: appOrigin,
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      command: "node --experimental-strip-types ../local/src/server/start.ts",
      cwd: browserRoot,
      url: `${serviceOrigin}/index.html`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: {
        P18_DATABASE_PATH: databasePath,
        P18_PORT: String(servicePort),
        P18_PROFILE: "local",
        P18_EMAIL_AUTH_ENABLED: "true",
        P18_DEV_MAGIC_LINKS_ENABLED: "true",
        BETTER_AUTH_BASE_URL: serviceOrigin,
        P18_LEASE_DURATION_MS: "900",
        P18_LEASE_RENEWAL_INTERVAL_MS: "150",
      },
    },
  ],
});
