import { expect, test } from "@playwright/test";

test("landing renders with tokens and fixtures-mode API", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("the odds it dies");
  // No debug line on the page; the mode shows in the banner
  await expect(page.getByText(/api: ok/)).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "synthetic demo data" })).toBeVisible();
  const nav = page.getByRole("navigation", { name: "Main" });
  await expect(nav.getByRole("link", { name: "Track record" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Status", exact: true }).first()).toBeVisible();
  await expect(page.getByText("Not financial advice.")).toBeVisible();
  const bg = await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
  expect(bg).toBe("rgb(244, 240, 255)");
});
