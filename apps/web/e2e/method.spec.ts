import { expect, test } from "@playwright/test";

test.describe("/method (fixtures mode)", () => {
  test("renders sections, the contents list and the receipts card", async ({ page }) => {
    await page.goto("/method");
    await expect(page.getByRole("heading", { level: 1, name: "method" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "what is predicted" })).toBeVisible();
    await expect(page.getByText(/if it does not beat baseline A we say so/)).toBeVisible();
    await page
      .getByRole("navigation", { name: "On this page" })
      .getByRole("link", { name: "on-chain receipts" })
      .click();
    await expect(page).toHaveURL(/#receipts$/);
    await expect(page.getByText("protocol sha256")).toBeVisible();
    await expect(page.getByText(/Synthetic demo values/)).toBeVisible();
    await expect(page.getByRole("link", { name: "Data provided by CoinGecko" }).first()).toBeVisible();
  });
});
