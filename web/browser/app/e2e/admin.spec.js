import { expect, test } from "@playwright/test";

const adminCapabilities = [
  "accounts.grant_admin", "accounts.manage_admin_capabilities", "accounts.set_trusted",
  "campaign.block_candidates", "campaign.manage", "campaign.reset", "validation.read", "admin.audit.read",
];

function commonApi(page, { role = "administrator", capabilities = adminCapabilities } = {}) {
  let paused = false;
  page.route("**/api/account/session", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
    authenticated: true, user: { email: role === "administrator" ? "admin@example.test" : "member@example.test" },
  }) }));
  page.route("**/api/campaigns", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
    items: [{ campaignId: "campaign-1", length: 16 }],
  }) }));
  page.route("**/api/leaderboard/contributions?limit=20", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ rows: [], refreshedAtMs: 0 }) }));
  page.route("**/api/admin/**", async route => {
    const url = new URL(route.request().url());
    if (role !== "administrator") return route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ error: "administrator access is required" }) });
    if (url.pathname === "/api/admin/overview") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      principal: { accountId: "admin", role, capabilities },
      campaigns: [{ campaignId: "campaign-1", name: "Length 16", length: 16, status: paused ? "paused" : "dispatch open", dispatchPaused: paused,
        generation: 1, activeLeases: 0, pendingReviews: 0, serviceHealth: { api: "available" } }],
      campaignOperationsSupported: true, review: { pending: 0 },
    }) });
    if (url.pathname === "/api/admin/campaigns/campaign-1/dispatch" && route.request().method() === "POST") {
      const body = route.request().postDataJSON();
      paused = body.paused;
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ campaignId: "campaign-1", paused }) });
    }
    if (url.pathname === "/api/admin/accounts") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [], nextCursor: null }) });
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [] }) });
  });
}

test("administrators can pause dispatch and see the saved state on desktop and mobile", async ({ page }) => {
  commonApi(page);
  await page.goto("/admin/campaign-operations");
  await expect(page.getByRole("heading", { name: "Campaign operations" })).toBeVisible();
  await page.getByLabel("Reason for this change").fill("maintenance window");
  await page.getByRole("button", { name: "Pause dispatch" }).click();
  await expect(page.getByText("Dispatch paused.")).toBeVisible();
  await expect(page.locator(".admin-inline-meta")).toContainText("paused");

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("link", { name: "Trust & review" }).click();
  await expect(page.getByRole("heading", { name: "Trust & review" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Search accounts" })).toBeVisible();
});

test("regular users cannot open administrator screens", async ({ page }) => {
  commonApi(page, { role: "user", capabilities: [] });
  await page.goto("/admin/campaign-operations");
  await expect(page.getByRole("heading", { name: "Access unavailable" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Pause dispatch" })).toHaveCount(0);
});
