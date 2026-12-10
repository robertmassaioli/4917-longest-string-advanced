import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { GuestSessionRequest } from "../../protobuf-api.js";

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

test("magic-link volunteer can complete one candidate run", async ({ page }) => {
  runLocalAuthCommand("web/local/src/dev/seed-dev-users.ts");

  // Requesting a magic link first establishes the guest session that the
  // callback associates with this account.
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(email);
  const guestSessionCreated = page.waitForResponse(response =>
    response.url().endsWith("/api/v1/guest-session") && response.request().method() === "POST" && response.ok(),
  );
  await page.getByRole("button", { name: "Email me a sign-in link" }).click();
  const guestSessionResponse = await guestSessionCreated;
  expect(guestSessionResponse.headers()["content-type"]).toContain("application/protobuf");
  expect(guestSessionResponse.request().headers()["content-type"]).toContain("application/protobuf");
  expect(guestSessionResponse.request().postDataBuffer()).toEqual(Buffer.from(new GuestSessionRequest().serializeBinary()));
  await expect(page.locator(".auth-notice")).toContainText("a sign-in link is on its way");

  const magicLinkOutput = runLocalAuthCommand("web/local/src/dev/magic-link-cli.ts", ["--email", email]);
  const magicLink = magicLinkOutput.split(/\s+/).find(value => value.startsWith(`${origin}/api/auth/magic-link/verify?`));
  expect(magicLink, "the local magic-link helper should print a URL for the verified fixture").toBeTruthy();

  await page.goto(magicLink);
  await expect(page).toHaveURL(`${origin}/`);
  await page.goto("/account");
  await expect(page.getByText(email, { exact: true })).toBeVisible();
  await expect(page.getByText("Verified email", { exact: true })).toBeVisible();

  await page.goto("/");
  await expect(page.locator("#solve-unit")).toBeEnabled();
  await page.getByRole("link", { name: "Run setup" }).click();
  await page.locator('input[name="run-type"][value="count"]').check();
  await page.locator("#solve-count").fill("1");
  await page.locator("#solve-unit-size").fill("1");
  await page.locator("#solve-backend").selectOption("cpu");
  await page.locator("#solve-cpu-workers").selectOption("1");
  await page.getByRole("link", { name: "Back to campaign" }).click();

  const output = page.locator("#solve-output");
  await page.getByRole("button", { name: "Start run" }).click();
  await expect(output).toContainText(/Run .* — completed/, { timeout: 90_000 });
  await expect(output).toContainText("Completed locally: 1");
  await expect(output).toContainText("Received: 1");
});
