import { expect, test } from "@playwright/test";

test("landing renders with tokens and fixtures-mode API", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("the odds it dies");
  await expect(page.getByText("api: ok · mode fixtures")).toBeVisible();
  await expect(page.getByText("Not financial advice.")).toBeVisible();
  const bg = await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
  expect(bg).toBe("rgb(244, 240, 255)");
});
