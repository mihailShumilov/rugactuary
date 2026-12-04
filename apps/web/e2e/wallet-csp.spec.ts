import { expect, test } from "@playwright/test";
import pack from "../../../fixtures/web/token-pack.json" with { type: "json" };
import { installMockWallet } from "./mock-wallet";

/**
 * The capped-buy panel on /t/:mint under the production build's strict CSP (public/_headers), with a mocked
 * Wallet Standard wallet. Fixtures mode: the server refuses to build ("fixtures: no transaction"), so the wallet is
 * never asked to sign; the mock throws if it is.
 */
test("capped buy panel: mocked wallet connects, fixtures build is refused, no CSP violations", async ({ page }) => {
  const consoleCsp: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error" && /Content Security Policy/i.test(m.text())) consoleCsp.push(m.text());
  });
  await installMockWallet(page);

  const res = await page.goto(`/t/${pack.demo.trained}`);
  const csp = res?.headers()["content-security-policy"] ?? "";
  expect(csp).toContain("connect-src 'self'");
  expect(csp).toContain("script-src 'self'");

  const panel = page.getByTestId("capped-buy");
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "connect mock wallet" }).click();
  await expect(panel.getByText(/^connected/)).toBeVisible();

  const build = page.waitForResponse((r) => r.url().endsWith("/api/buy/build"));
  await panel.getByRole("button", { name: /^get a capped quote for \$\d+ max loss if it dies$/ }).click();
  expect((await build).status()).toBe(422);
  await expect(panel.getByRole("alert")).toContainText("fixtures: no transaction");
  await expect(panel.getByRole("button", { name: /^ape .* \(capped\)$/ })).toHaveCount(0);

  await page.waitForLoadState("networkidle");
  const seen = await page.evaluate(() => {
    const w = window as unknown as { __csp: string[]; __signRequests: number };
    return { csp: w.__csp, signRequests: w.__signRequests };
  });
  expect([...seen.csp, ...consoleCsp]).toEqual([]);
  expect(seen.signRequests).toBe(0);
});

test("capped buy is not offered for the M0 base-rate token", async ({ page }) => {
  await installMockWallet(page);
  await page.goto(`/t/${pack.demo.baserate}`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.getByRole("button", { name: "ape (capped), unavailable" })).toBeDisabled();
  await expect(page.getByTestId("capped-buy")).toHaveCount(0);
});
