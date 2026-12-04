import { expect, test } from "@playwright/test";

const ADDRESS = "So11111111111111111111111111111111111111112";

test.describe("wallet view (fixtures mode)", () => {
  test("pasting an address shows totals, horizon, estimate label and attribution", async ({ page }) => {
    await page.goto("/wallet");
    await page.getByLabel("paste a solana wallet address").fill(ADDRESS);
    await page.getByRole("button", { name: "check my wallet" }).click();
    await expect(page).toHaveURL(new RegExp(`/wallet#${ADDRESS}$`));
    await expect(page.getByText("expected loss across your tracked long-tail holdings")).toBeVisible();
    await expect(page.getByText("if they all die:")).toBeVisible();
    await expect(page.getByText(/dead at (hour \d+|day 7)/).first()).toBeVisible();
    await expect(page.getByText("Rug Actuary estimate").first()).toBeVisible();
    await expect(page.getByText("we don't store your address").first()).toBeVisible();
    await expect(page.getByRole("link", { name: "Data provided by CoinGecko" }).first()).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "synthetic demo data" })).toBeVisible();
  });

  test("a bad address is rejected on the form", async ({ page }) => {
    await page.goto("/wallet");
    await page.getByLabel("paste a solana wallet address").fill("nope");
    await page.getByRole("button", { name: "check my wallet" }).click();
    await expect(page.getByRole("alert")).toContainText("doesn't look like a solana address");
  });

  test("a rate limit shows the server message and a retry hint", async ({ page }) => {
    await page.route("**/api/wallet", (r) =>
      r.fulfill({ status: 429, json: { error: { code: "rate_limited", message: "Too many wallet lookups." } } }),
    );
    // Direct load: the address is in the fragment, so this is a plain /wallet page load.
    await page.goto(`/wallet#${ADDRESS}`);
    await expect(page.getByRole("alert")).toContainText("Too many wallet lookups.");
    await expect(page.getByRole("alert")).toContainText("wait about a minute");
  });

  test("the address never appears in a request URL (POST body only)", async ({ page }) => {
    const urls: string[] = [];
    page.on("request", (r) => urls.push(r.url()));
    await page.goto(`/wallet#${ADDRESS}`);
    await expect(page.getByText("expected loss across your tracked long-tail holdings")).toBeVisible();
    expect(urls.filter((u) => u.includes(ADDRESS))).toEqual([]);
  });

  test("nav link opens the wallet page", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Wallet" }).click();
    await expect(page).toHaveURL(/\/wallet$/);
  });
});
