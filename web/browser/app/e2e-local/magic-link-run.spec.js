import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const email = process.env.P18_E2E_EMAIL ?? "new-volunteer@example.test";
const baseURL = process.env.P18_E2E_BASE_URL ?? process.env.P18_PUBLIC_ORIGIN;
if (!baseURL) throw new Error("Set P18_E2E_BASE_URL to the running local service origin.");
const origin = new URL(baseURL).origin;
const authEnv = { ...process.env, P18_PROFILE: "local", P18_PUBLIC_ORIGIN: origin };

function runLocalAuthCommand(script, args = []) {
  return execFileSync(process.execPath, ["--experimental-strip-types", script, ...args], {
    cwd: repositoryRoot,
    env: authEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

test("magic-link volunteer can submit a candidate-range contribution", async ({ page }) => {
  runLocalAuthCommand("web/local/src/dev/seed-dev-users.ts");
  await page.addInitScript(() => {
    localStorage.setItem("p18-last-speed-test-v1", JSON.stringify({
      cpu: { rate: 1_000_000_000_000, elapsedSeconds: 30 }, cpuMulticore: null, cpuWorkers: 1, gpu: null,
      recommendedBackend: "cpu", fastestCpuBackend: "cpu", fastestBackend: "cpu",
    }));
    const NativeWorker = window.Worker;
    window.Worker = class TestWorker {
      constructor(url, options) {
        if (!String(url).includes("evaluator-worker.js")) return new NativeWorker(url, options);
        this.onmessage = null;
        this.onerror = null;
      }
      postMessage(message) {
        if (message.type !== "solve-unit") return;
        const { assignment } = message;
        const width = (BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId)).toString();
        const result = { protocolVersion: assignment.protocolVersion, kind: "unit-result", jobId: assignment.jobId,
          campaignId: assignment.campaignId, leaseGeneration: assignment.lease.generation, evaluator: assignment.evaluator,
          outcomes: { halted: "0", cycled: "0", pruned: width, errors: "0" }, winnersByLength: {} };
        setTimeout(() => this.onmessage?.({ data: { type: "solve-result", poolProtocolVersion: message.poolProtocolVersion,
          chunkId: message.chunkId, chunkInterval: assignment.interval, result, backendUsed: "cpu", fallbackReason: null } }), 0);
      }
      terminate() {}
    };
  });
  let guestSessionRequests = 0;
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith("/api/v1/guest-session")) guestSessionRequests++;
  });

  // Sign-in creates or reuses the account directly; there is no guest identity
  // to provision or link before opening the magic link.
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByRole("button", { name: "Email me a sign-in link" }).click();
  await expect(page.locator(".auth-notice")).toContainText("a sign-in link is on its way");
  expect(guestSessionRequests).toBe(0);

  const magicLinkOutput = runLocalAuthCommand("web/local/src/dev/magic-link-cli.ts", ["--email", email]);
  const magicLink = magicLinkOutput.split(/\s+/).find(value => value.startsWith(`${origin}/api/auth/magic-link/verify?`));
  expect(magicLink, "the local magic-link helper should print a URL for the verified fixture").toBeTruthy();

  await page.goto(magicLink);
  await expect(page).toHaveURL(`${origin}/`);
  expect((await page.context().cookies()).map(cookie => cookie.name)).not.toContain("p18_guest");
  await page.goto("/account");
  await expect(page.getByText(email, { exact: true })).toBeVisible();
  await expect(page.getByText("Verified email", { exact: true })).toBeVisible();

  await page.goto("/");
  await expect(page.locator("#solve-unit")).toBeEnabled();
  await page.getByRole("link", { name: "Run setup" }).click();
  await page.locator('input[name="run-type"][value="count"]').check();
  await page.locator("#solve-count").fill("1");
  await page.locator("#solve-backend").selectOption("cpu");
  await page.locator("#solve-cpu-workers").selectOption("1");
  await page.getByRole("link", { name: "Back to campaign" }).click();

  const output = page.locator("#solve-output");
  await page.getByRole("button", { name: "Start run" }).click();
  await expect(page.getByRole("dialog", { name: "Your run is ready" })).toBeVisible();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  // The shared campaign stays active after one range is submitted. Verify this
  // browser completed and uploaded its assigned range instead of expecting the
  // entire campaign to finish.
  await expect(output).toContainText(/Completed locally: [1-9][\d,]*/, { timeout: 90_000 });
  await expect(output).toContainText(/Received: [1-9][\d,]*/);
  await expect(output).toContainText(/Receipts shown: [1-9][\d,]*/);
  expect(guestSessionRequests).toBe(0);
});
