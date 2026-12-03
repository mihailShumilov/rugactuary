import { expect, test } from "@playwright/test";
import pack from "../../../fixtures/web/token-pack.json" with { type: "json" };

/** Security m3: the production build is served with a strict CSP (public/_headers) and the pages still work under it. */
test.describe("Content-Security-Policy (production build)", () => {
  for (const path of ["/", "/track-record", `/t/${pack.demo.trained}`]) {
    test(`${path} is served with the strict CSP and renders without violations`, async ({ page }) => {
      const violations: string[] = [];
      page.on("console", (m) => {
        if (m.type() === "error" && /Content Security Policy/i.test(m.text())) violations.push(m.text());
      });
      await page.addInitScript(() => {
        document.addEventListener("securitypolicyviolation", (e) => {
          (window as unknown as { __csp: string[] }).__csp ??= [];
          (window as unknown as { __csp: string[] }).__csp.push(`${e.violatedDirective} ${e.blockedURI}`);
        });
      });
      const thirdParty: string[] = [];
      page.on("request", (r) => {
        if (/googletagmanager|google-analytics/.test(r.url())) thirdParty.push(r.url());
      });
      const res = await page.goto(path);
      const csp = res?.headers()["content-security-policy"] ?? "";
      for (const d of [
        "default-src 'self'",
        "connect-src 'self'",
        "frame-ancestors 'none'",
        "object-src 'none'",
        "base-uri 'none'",
      ]) {
        expect(csp).toContain(d);
      }
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      if (path === "/track-record") {
        // data fetched over connect-src 'self'
        await expect(page.getByRole("heading", { name: "P(dead at hour 24)" })).toBeVisible();
        await expect(page.getByRole("table", { name: "On-chain batches, newest first" })).toBeVisible();
      }
      await page.waitForLoadState("networkidle");
      const seen = await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? []);
      expect([...seen, ...violations]).toEqual([]);
      // Analytics loads on the production hostnames only (public/gtm-init.js), never here.
      expect(thirdParty).toEqual([]);
    });
  }
});
