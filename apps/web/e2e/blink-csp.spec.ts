import { expect, test } from "@playwright/test";
import pack from "../../../fixtures/web/token-pack.json" with { type: "json" };
import { installMockWallet } from "./mock-wallet";

/** /blink/:mint under the production build's strict CSP: Action GET, lazy wallet chunk, POST refusal, icon. */
test("blink preview: direct load, wallet connects, fixtures POST refused, no CSP violations", async ({ page }) => {
  const consoleCsp: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error" && /Content Security Policy/i.test(m.text())) consoleCsp.push(m.text());
  });
  await installMockWallet(page);

  const res = await page.goto(`/blink/${pack.demo.trained}`);
  expect(res?.status()).toBe(200);
  const csp = res?.headers()["content-security-policy"] ?? "";
  expect(csp).toContain("connect-src 'self'");
  expect(csp).toContain("script-src 'self'");
  expect(csp).toContain("img-src 'self'");

  const card = page.getByRole("region", { name: "Blink" });
  await expect(card.getByRole("img", { name: /^odds card/ })).toBeVisible();
  await card.getByRole("button", { name: "use this blink with a wallet" }).click();
  await card.getByRole("button", { name: "connect mock wallet" }).click();
  await expect(card.getByText(/^connected/)).toBeVisible();
  const post = page.waitForResponse((r) => r.request().method() === "POST" && r.url().includes("budget=25"));
  await card.getByRole("button", { name: /^\$25 max loss if it dies/ }).click();
  expect((await post).status()).toBe(422);
  await expect(card.getByRole("alert")).toContainText(/^fixtures: no transaction/);

  await page.waitForLoadState("networkidle");
  const seen = await page.evaluate(() => {
    const w = window as unknown as { __csp: string[]; __signRequests: number };
    return { csp: w.__csp, signRequests: w.__signRequests };
  });
  expect([...seen.csp, ...consoleCsp]).toEqual([]);
  expect(seen.signRequests).toBe(0);
});

test("blink preview: disabled action renders without violations", async ({ page }) => {
  await installMockWallet(page);
  await page.goto(`/blink/${pack.demo.baserate}`);
  await expect(page.getByRole("region", { name: "Blink" }).getByRole("alert")).toContainText("first trained model");
  await page.waitForLoadState("networkidle");
  expect(await page.evaluate(() => (window as unknown as { __csp: string[] }).__csp)).toEqual([]);
});
