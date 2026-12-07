import { expect, test } from "@playwright/test";

test.describe("/builders (fixtures mode)", () => {
  test("renders open and resolved questions, the settlement text and the verify command", async ({ page }) => {
    await page.goto("/builders");
    await expect(page.getByRole("heading", { level: 1, name: "builders" })).toBeVisible();
    await expect(page.getByText(/A question resolves YES when/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Copy verify command" })).toBeVisible();
    await expect(page.getByRole("figure", { name: "verify command" })).toContainText(
      "pnpm verify outcomes <resolve_batch_id>",
    );
    await expect(page.getByRole("link", { name: /label L1/ })).toHaveAttribute("href", /\/method#predicted$/);

    const items = page.locator("[data-question]:visible");
    await expect(items.first()).toBeVisible();
    await expect(items.first()).not.toContainText(/outcome/i);
    await expect(page.locator("a[href^='https://solscan.io']")).toHaveCount(0);

    await page.getByRole("button", { name: "resolved", exact: true }).click();
    await expect(items.first()).toContainText(/outcome|dead|alive|void/i);
    await expect(items.first()).toContainText(/dead|alive|void/);
    await expect(page.getByText("Rug Actuary estimate").first()).toBeVisible();
    await expect(page.getByRole("heading", { name: "honest caveats" })).toBeVisible();
  });

  test("head filter narrows the feed", async ({ page }) => {
    await page.goto("/builders");
    await page.getByRole("button", { name: "resolved", exact: true }).click();
    await page.getByRole("button", { name: "72 h", exact: true }).click();
    await expect(page.getByRole("button", { name: "72 h", exact: true })).toHaveAttribute("aria-pressed", "true");
    const items = page.locator("[data-question]:visible");
    await expect(items.first()).toBeVisible();
    await expect(items.first()).toContainText("72 h");
    await expect(items.filter({ hasNotText: "72 h" })).toHaveCount(0);
  });

  test("load more appends the next page", async ({ page }) => {
    await page.goto("/builders");
    const rows = page.locator("[data-question]:visible");
    await expect(rows.first()).toBeVisible();
    const before = await rows.count();
    await page.getByRole("button", { name: "load more" }).click();
    await expect.poll(() => rows.count()).toBeGreaterThan(before);
  });

  test("empty state when no 7 d question has resolved", async ({ page }) => {
    await page.goto("/builders");
    await page.getByRole("button", { name: "resolved", exact: true }).click();
    await page.getByRole("button", { name: "7 d", exact: true }).click();
    await expect(page.getByText(/No 7 d question has resolved yet/)).toBeVisible();
  });

  test("shows an error state with retry", async ({ page }) => {
    await page.route("**/api/markets**", (r) =>
      r.fulfill({ status: 500, json: { error: { code: "internal", message: "x" } } }),
    );
    await page.goto("/builders");
    await expect(page.getByRole("alert")).toContainText("Could not load the questions");
    await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
  });

  test("reading note, settlement example, pool-age filter and offset per row", async ({ page }) => {
    await page.goto("/builders");
    await expect(page.getByRole("heading", { name: "how to read these" })).toBeVisible();
    await expect(page.getByText(/not a cumulative/)).toBeVisible();
    await expect(page.getByRole("link", { name: /settle-market\.ts/ })).toHaveAttribute(
      "href",
      "https://github.com/mihailShumilov/rugactuary/blob/main/examples/settle-market.ts",
    );
    await expect(page.getByRole("figure", { name: "settlement script command" })).toContainText(
      "pnpm exec tsx examples/settle-market.ts --limit 5",
    );
    await expect(page.locator("[data-question]:visible").first()).toBeVisible();
    const urls: string[] = [];
    page.on("request", (r) => urls.push(r.url()));
    await page.getByRole("button", { name: "≥ 24 h", exact: true }).click();
    await expect(page.getByRole("button", { name: "≥ 24 h", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => urls.some((u) => u.includes("min_offset_h=24"))).toBe(true);
    await page.getByRole("button", { name: "resolved", exact: true }).click();
    await expect(page.getByTestId("inactive-share")).toBeVisible();
  });
});
