import { expect, test } from "@playwright/test";

test.describe("/status (fixtures mode)", () => {
  test("renders counts, model, decision points and the attribution footer", async ({ page }) => {
    await page.goto("/status");
    await expect(page.getByRole("heading", { level: 1, name: "status" })).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "synthetic demo data" })).toBeVisible();
    await expect(page.getByText("Commit batches", { exact: true })).toBeVisible();
    await expect(page.getByText("Resolved outcomes", { exact: true })).toBeVisible();
    await expect(page.getByText("Active model hash", { exact: true })).toBeVisible();
    // Offline there is no gate ledger: say why instead of showing zeros
    await expect(page.getByRole("heading", { name: "CoinGecko credits used, by category" })).toBeVisible();
    await expect(page.getByText("Not available: fixtures mode.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Decision points by state" })).toBeVisible();
    await expect(page.getByText("skipped", { exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Data provided by CoinGecko" })).toBeVisible();
  });

  test("shows the credits table when the gate ledger exists", async ({ page }) => {
    await page.route("**/api/status", async (r) => {
      const res = await r.fetch();
      const body = await res.json();
      body.gate = {
        available: true,
        as_of: 1796688000,
        credits_total: 120,
        by_day: [
          { day: "2026-12-06", category: "collect", credits: 100, calls: 50, errors: 1 },
          { day: "2026-12-07", category: "probe", credits: 20, calls: 4, errors: 0 },
        ],
      };
      await r.fulfill({ response: res, json: body });
    });
    await page.goto("/status");
    const table = page.getByRole("table", { name: "CoinGecko credits, calls and errors by category" });
    await expect(table.getByRole("row")).toHaveCount(3);
    await expect(table.getByRole("row", { name: /collect/ })).toContainText("100");
  });

  test("shows an error state with retry", async ({ page }) => {
    await page.route("**/api/status", (r) =>
      r.fulfill({ status: 500, json: { error: { code: "internal", message: "x" } } }),
    );
    await page.goto("/status");
    await expect(page.getByRole("alert")).toContainText("Could not load the status");
    await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
  });

  test("is reachable from the footer", async ({ page }) => {
    await page.goto("/");
    // Header link on wider screens, footer link below sm
    await page.getByRole("link", { name: "Status", exact: true }).first().click();
    await expect(page).toHaveURL(/\/status$/);
  });
});
