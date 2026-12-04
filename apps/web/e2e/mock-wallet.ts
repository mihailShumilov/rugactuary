import type { Page } from "@playwright/test";
import { getAddressDecoder } from "@solana/kit";

/**
 * A mocked Wallet Standard wallet ("Mock Wallet") for e2e. It connects, but throws if asked to sign: in fixtures mode
 * the server refuses to build, so no test should ever reach the wallet prompt. Also records CSP violations in
 * `window.__csp` and sign requests in `window.__signRequests`.
 */
const KEY = Uint8Array.from({ length: 32 }, (_, i) => i + 7);
export const ACCOUNT = getAddressDecoder().decode(KEY);

export async function installMockWallet(page: Page) {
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
