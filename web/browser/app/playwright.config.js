import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  workers: 2,
  reporter: "list",
  timeout: 20_000,
  use: { baseURL: "http://127.0.0.1:4173", browserName: "chromium", headless: true },
  webServer: {
    command: "cd .. && bun run build:ui && bunx vite preview --config vite.config.js --host 127.0.0.1 --port 4173",
    url: "http://127.0.0.1:4173",
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
