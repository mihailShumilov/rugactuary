/**
 * The interactive part of the Blink preview (lazy chunk with the wallet stack). Like any Actions client:
 *   button → fill `{param}` placeholders → POST { account } to the href → parse ActionPostResponse
 *   → decode and check the unsigned v0 tx (fee payer = the connected wallet) → simulate via /api/rpc
 *   → the wallet signs → send via /api/rpc → poll status.
 * The server builds the transaction (capped at S*); nothing here builds or changes one. Wallet connection and
 * sign/send are the capped buy panel's (wallet-session.tsx, buy-flow.ts). `links.next` (chaining) is not followed.
 */
import { shortAddress } from "@rug-actuary/core";
import type { Base64EncodedWireTransaction } from "@solana/kit";
import { useAction } from "@solana/react";
import { useState } from "react";
import { BlinkError, type LinkedAction, postAction, resolveHref } from "@/lib/blink/action-client";
import { BuyFlowError, type Confirmation, decodeUnsigned, signSendConfirm, simulate } from "../wallet/buy-flow";
import {
  ConnectedBar,
  NO_WALLET_HINT,
  useWalletSession,
  WalletChooser,
  walletErrorText,
} from "../wallet/wallet-session";
import { ActionControls } from "./action-controls";

export type BlinkActionsProps = { actionUrl: string; buttons: ReadonlyArray<LinkedAction> };

type Done = { signature: string; status: Confirmation };

function errorText(e: unknown): string {
  return e instanceof BlinkError ? e.message : walletErrorText(e);
}

export default function BlinkActions({ actionUrl, buttons }: BlinkActionsProps) {
  const session = useWalletSession();
  const { client, connected, account, canV0 } = session;
  const [active, setActive] = useState<number | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const run = useAction(async (signal: AbortSignal, href: string): Promise<Done> => {
    if (!account || !connected) throw new BuyFlowError("connect a wallet first.");
    if (!connected.signer) throw new BuyFlowError("this wallet cannot sign transactions.");
    const url = resolveHref(href, actionUrl, window.location.origin);
    setMessage(null);
    setStep("asking the action for a transaction…");
    const res = await postAction(url, account);
    setMessage(res.message ?? null);
    setStep("checking and simulating the transaction…");
    const tx = await decodeUnsigned(res.transaction, account);
    const sim = await simulate(client.rpc, res.transaction as Base64EncodedWireTransaction);
    if (!sim.ok) throw new BuyFlowError(sim.error ?? "the transaction fails in simulation. nothing was signed.");
    setStep("check your wallet…");
    return signSendConfirm(client.rpc, connected.signer, tx, signal);
  });

  const busy = run.isRunning;
  const done = run.status === "success" ? run.data : undefined;

  return (
    <div className="space-y-4" data-testid="blink-actions">
      {connected ? (
        <ConnectedBar session={session} />
      ) : (
        <div>
          <p className="text-sm text-muted">
            connect a wallet to use the buttons. nothing is signed until your wallet asks.
          </p>
          <WalletChooser session={session} noWallet={<p className="text-sm text-muted">{NO_WALLET_HINT}</p>} />
        </div>
      )}
      {connected && !canV0 ? (
        <p role="alert" className="text-sm text-risk-high">
          this wallet cannot sign v0 transactions, which jupiter routes need.
        </p>
      ) : null}

      <ActionControls
        buttons={buttons}
        disabled={!connected || !canV0 || busy}
        busyIndex={busy ? active : null}
        busyLabel={step ?? "working…"}
        onRun={(i, href) => {
          setActive(i);
          run.dispatch(href);
        }}
      />

      <div aria-live="polite" className="space-y-2 text-sm">
        {message ? (
          <p data-testid="blink-message" className="rounded-md border-2 border-border bg-surface-2 p-3">
            <span className="font-bold">the action says:</span> {message}
          </p>
        ) : null}
        {!busy && run.error ? (
          <p role="alert" className="font-bold text-risk-high">
            {errorText(run.error)}
          </p>
        ) : null}
        {done ? (
          <p>
            {done.status === "confirmed"
              ? "confirmed. "
              : done.status === "failed"
                ? "the transaction failed on-chain. "
                : "sent, not confirmed yet. "}
            <a
              className="font-mono underline underline-offset-2"
              href={`https://solscan.io/tx/${done.signature}`}
              target="_blank"
              rel="noreferrer"
            >
              {shortAddress(done.signature, 6, 6)}
            </a>
          </p>
        ) : null}
      </div>
    </div>
  );
}
