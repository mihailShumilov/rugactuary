import { expect, type Page, test } from "@playwright/test";
import { getAddressDecoder } from "@solana/kit";
import pack from "../../../fixtures/web/token-pack.json" with { type: "json" };

/**
 * The capped-buy panel on /t/:mint under the production build's strict CSP (public/_headers), with a mocked
 * Wallet Standard wallet. Fixtures mode: the server refuses to build ("fixtures: no transaction"), so the wallet is
 * never asked to sign; the mock throws if it is.
 */
const KEY = Uint8Array.from({ length: 32 }, (_, i) => i + 7);
const ACCOUNT = getAddressDecoder().decode(KEY);

async function installMockWallet(page: Page) {
  await page.addInitScript(
    ({ address, key }) => {
      const w = window as unknown as { __csp: string[]; __signRequests: number };
      w.__csp = [];
      w.__signRequests = 0;
      document.addEventListener("securitypolicyviolation", (e) => {
        w.__csp.push(`${e.violatedDirective} ${e.blockedURI}`);
      });
      type Listener = (props: { accounts?: unknown[] }) => void;
      const listeners = new Set<Listener>();
      const account = {
        address,
        publicKey: new Uint8Array(key),
        chains: ["solana:mainnet"],
        features: ["solana:signTransaction"],
      };
      const wallet = {
        version: "1.0.0",
        name: "Mock Wallet",
        icon: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='8' height='8'/%3E",
        chains: ["solana:mainnet"],
        accounts: [] as unknown[],
        features: {
          "standard:connect": {
            version: "1.0.0",
            connect: async () => {
              wallet.accounts = [account];
              for (const l of listeners) l({ accounts: wallet.accounts });
              return { accounts: wallet.accounts };
            },
          },
          "standard:disconnect": {
            version: "1.0.0",
            disconnect: async () => {
              wallet.accounts = [];
              for (const l of listeners) l({ accounts: [] });
            },
          },
          "standard:events": {
            version: "1.0.0",
            on: (_event: string, l: Listener) => {
              listeners.add(l);
              return () => listeners.delete(l);
            },
          },
          "solana:signTransaction": {
            version: "1.0.0",
            supportedTransactionVersions: ["legacy", 0],
            signTransaction: async () => {
              w.__signRequests += 1;
              throw new Error("mock wallet: must not be asked to sign in fixtures mode");
            },
          },
        },
      };
      const callback = ({ register }: { register: (x: unknown) => void }) => register(wallet);
      window.addEventListener("wallet-standard:app-ready", (e) =>
        callback((e as CustomEvent<{ register: (x: unknown) => void }>).detail),
      );
      window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: callback }));
    },
    { address: ACCOUNT, key: [...KEY] },
  );
}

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
