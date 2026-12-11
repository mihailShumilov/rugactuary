/**
 * The app's one Wallet Standard connection (kit-plugin-wallet + @solana/react), shared by the capped buy panel and
 * the Blink preview. Lazy: only imported from lazily loaded chunks, never from the initial bundle.
 */
import { shortAddress } from "@rug-actuary/core";
import { address } from "@solana/kit";
import {
  useConnect,
  useConnectedWallet,
  useDisconnect,
  useIsWalletReady,
  useWallets,
} from "@solana/kit-plugin-wallet/react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { BuyFlowError } from "./buy-flow";
import { getWalletClient } from "./wallet-client";

export function useWalletSession() {
  const client = getWalletClient();
  const ready = useIsWalletReady(client);
  const wallets = useWallets(client);
  const connected = useConnectedWallet(client);
  const connect = useConnect(client);
  const disconnect = useDisconnect(client);
  const account = connected ? address(connected.account.address) : null;
  const canV0 = connected?.supportedTransactionVersions.has(0) ?? false;
  return { client, ready, wallets, connected, connect, disconnect, account, canV0 };
}

export type WalletSession = ReturnType<typeof useWalletSession>;

/** Readable copy for wallet and flow errors; never echoes raw wallet internals. */
export function walletErrorText(e: unknown): string {
  if (e instanceof BuyFlowError) return e.message;
  if (e instanceof Error && /reject|denied|cancel/i.test(e.message))
    return "you declined in the wallet. nothing was sent.";
  return "something went wrong. nothing was sent unless a signature is shown below.";
}

/** Not connected: "looking for wallets…", the list of wallets to connect, or `noWallet` when none is installed. */
export function WalletChooser({ session, noWallet }: { session: WalletSession; noWallet: ReactNode }) {
  const { ready, wallets, connect } = session;
  if (!ready) return <p className="mt-3 text-sm text-muted">looking for wallets…</p>;
  return (
    <div className="mt-3">
      {wallets.length === 0 ? (
        noWallet
      ) : (
        <ul className="flex flex-wrap gap-3" aria-label="wallets">
          {wallets.map((w) => (
            <li key={w.name}>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                disabled={connect.isRunning}
                onClick={() => connect.dispatch(w)}
              >
                connect {w.name.toLowerCase()}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {connect.error ? (
        <p role="alert" className="mt-2 text-sm text-risk-high">
          {walletErrorText(connect.error)}
        </p>
      ) : null}
    </div>
  );
}

/** "connected Ab12…xY9z · disconnect". */
export function ConnectedBar({ session }: { session: WalletSession }) {
  if (!session.connected) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <span>
        connected <span className="font-mono">{shortAddress(session.connected.account.address)}</span>
      </span>
      <Button type="button" variant="link" size="sm" className="min-h-11" onClick={() => session.disconnect.dispatch()}>
        disconnect
      </Button>
    </div>
  );
}

export const NO_WALLET_HINT =
  "no solana wallet found. install a wallet-standard wallet (phantom, solflare, backpack) and reload.";
