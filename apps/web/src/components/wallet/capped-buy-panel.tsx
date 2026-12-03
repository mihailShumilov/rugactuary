/**
 * Wallet connect + "ape $X (capped)" (BUILD_SPEC §10.2, ADR 008). Lazy-loaded through <CappedBuy>.
 * Order: connect → build on the server (capped at S*, simulated there) → simulate again here → show the summary
 * → the user presses the capped CTA → wallet signs → send via /api/rpc → poll status.
 * Same-origin only (/api/buy/build, /api/rpc), so it runs under the strict CSP (connect-src 'self', no inline styles).
 */
import { formatPctInt, formatUsd, formatUsdCents, shortAddress } from "@rug-actuary/core";
import { address } from "@solana/kit";
import {
  useConnect,
  useConnectedWallet,
  useDisconnect,
  useIsWalletReady,
  useWallets,
} from "@solana/kit-plugin-wallet/react";
import { useAction } from "@solana/react";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  type Built,
  BuyFlowError,
  type Confirmation,
  confirm,
  decodeUnsigned,
  requestBuild,
  type SimulationView,
  send,
  signWithWallet,
  simulate,
} from "./buy-flow";
import { getWalletClient } from "./wallet-client";

export type CappedBuyProps = {
  mint: string;
  /**
   * Controlled limits (the token page's sizing calculator): T = max loss if it dies, B = optional average loss.
   * When set, the panel has no input of its own.
   */
  limits?: { maxLossUsd: number; avgLossUsd: number | null };
  /** T for the panel's own input when uncontrolled (B is not set there). */
  defaultMaxLossUsd?: number;
  /** S* the page shows for these limits; the panel says so if the server's cap differs. */
  expectedSStar?: number;
  /** "inline" drops the card frame and heading (inside the sizing calculator). */
  variant?: "card" | "inline";
};

function errorText(e: unknown): string {
  if (e instanceof BuyFlowError) return e.message;
  if (e instanceof Error && /reject|denied|cancel/i.test(e.message))
    return "you declined in the wallet. nothing was sent.";
  return "something went wrong. nothing was sent unless a signature is shown below.";
}

type Prepared = { built: Built; sim: SimulationView };
type Sent = { signature: string; status: Confirmation };

export default function CappedBuyPanel({
  mint,
  limits,
  defaultMaxLossUsd = 25,
  expectedSStar,
  variant = "card",
}: CappedBuyProps) {
  const client = getWalletClient();
  const ready = useIsWalletReady(client);
  const wallets = useWallets(client);
  const connected = useConnectedWallet(client);
  const connect = useConnect(client);
  const disconnect = useDisconnect(client);
  const [draft, setDraft] = useState(String(defaultMaxLossUsd));
  const budgetId = useId();
  const titleId = useId();

  const controlled = limits !== undefined;
  const maxLoss = controlled ? limits.maxLossUsd : Number(draft);
  const avgLoss = controlled ? limits.avgLossUsd : null;
  const budgetValid = Number.isFinite(maxLoss) && maxLoss >= 1 && maxLoss <= 1000;
  const account = connected ? address(connected.account.address) : null;
  const canV0 = connected?.supportedTransactionVersions.has(0) ?? false;

  const prepare = useAction(async (_signal: AbortSignal, t: number, b: number | null): Promise<Prepared> => {
    if (!account) throw new BuyFlowError("connect a wallet first");
    const built = await requestBuild({ mint, account, maxLossUsd: t, avgLossUsd: b });
    await decodeUnsigned(built.transaction, account);
    const sim = await simulate(client.rpc, built.transaction as Parameters<typeof simulate>[1]);
    return { built, sim };
  });

  const ape = useAction(async (signal: AbortSignal, p: Prepared): Promise<Sent> => {
    if (!account || !connected?.signer) throw new BuyFlowError("this wallet cannot sign transactions");
    if (!p.sim.ok) throw new BuyFlowError("the swap fails in simulation; not asking the wallet to sign");
    const tx = await decodeUnsigned(p.built.transaction, account);
    const signed = await signWithWallet(connected.signer, tx, signal);
    const signature = signed.kind === "signed" ? await send(client.rpc, signed.wire) : signed.signature;
    const status = await confirm(client.rpc, signature, { signal });
    return { signature, status };
  });

  // A quote for other limits is stale: hide it once the page's limits change.
  const prepared =
    prepare.data &&
    prepare.data.built.summary.max_loss_usd === maxLoss &&
    prepare.data.built.summary.avg_loss_usd === avgLoss
      ? prepare.data
      : undefined;
  const s = prepared?.built.summary;
  const capMismatch = s !== undefined && expectedSStar !== undefined && Math.abs(s.s_star_usd - expectedSStar) >= 0.01;

  return (
    <section
      aria-labelledby={titleId}
      data-testid="capped-buy"
      className={cn(variant === "card" && "rounded-3xl border-[3px] border-border bg-surface p-5 text-text md:p-6")}
    >
      <h2 id={titleId} className={cn("font-extrabold tracking-tight", variant === "card" ? "text-lg" : "sr-only")}>
        ape with a cap
      </h2>
      {variant === "card" ? (
        <p className="mt-1 text-sm text-muted">
          we never build a buy above the max size for your max loss if it dies. you sign in your own wallet.
        </p>
      ) : null}

      {!ready ? (
        <p className="mt-3 text-sm text-muted">looking for wallets…</p>
      ) : !connected ? (
        <div className="mt-3">
          {wallets.length === 0 ? (
            <div className="space-y-2">
              <Button type="button" size="lg" disabled aria-describedby={`${titleId}-nowallet`}>
                ape {formatUsdCents(expectedSStar ?? maxLoss)} (capped)
              </Button>
              <p id={`${titleId}-nowallet`} className="text-sm text-muted">
                no solana wallet found. install a wallet-standard wallet (phantom, solflare, backpack) and reload.
              </p>
            </div>
          ) : (
            <ul className="flex flex-wrap gap-3" aria-label="wallets">
              {wallets.map((w) => (
                <li key={w.name}>
                  <Button
                    type="button"
                    variant="outline"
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
              {errorText(connect.error)}
            </p>
          ) : null}
        </div>
      ) : (
        <div className="mt-3 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span>
              connected <span className="font-mono">{shortAddress(connected.account.address)}</span>
            </span>
            <Button type="button" variant="link" size="sm" onClick={() => disconnect.dispatch()}>
              disconnect
            </Button>
          </div>
          {!canV0 ? (
            <p role="alert" className="text-sm text-risk-high">
              this wallet cannot sign v0 transactions, which jupiter routes need.
            </p>
          ) : null}

          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (budgetValid) prepare.dispatch(maxLoss, avgLoss);
            }}
          >
            {controlled ? null : (
              <label htmlFor={budgetId} className="flex flex-col gap-1 text-sm">
                max I can lose if it dies (usd, 1–1000)
                <input
                  id={budgetId}
                  inputMode="decimal"
                  type="number"
                  min={1}
                  max={1000}
                  step="any"
                  required
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  className="h-10 w-32 rounded-md border-2 border-border bg-surface px-3 font-mono"
                />
              </label>
            )}
            <Button type="submit" variant="outline" disabled={!budgetValid || !canV0 || prepare.isRunning}>
              {prepare.isRunning ? "pricing…" : `get a capped quote for ${formatUsd(maxLoss)} max loss if it dies`}
            </Button>
          </form>

          <div aria-live="polite" className="space-y-3">
            {prepare.error ? (
              <p role="alert" className="text-sm text-risk-high">
                {errorText(prepare.error)}
              </p>
            ) : null}
            {s && prepared ? (
              <>
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-md border-2 border-border bg-surface-2 p-4 text-sm">
                  <dt className="text-muted">max size (S*)</dt>
                  <dd className="font-mono">{formatUsdCents(s.s_star_usd)}</dd>
                  <dt className="text-muted">you put in</dt>
                  <dd className="font-mono">
                    {formatUsdCents(s.amount_usd)} ≈ {(Number(s.in_lamports) / 1e9).toFixed(4)} SOL
                  </dd>
                  <dt className="text-muted">bad death (90th pct)</dt>
                  <dd className="font-mono">
                    ≈ {formatUsdCents(s.tail_usd)} (limit {formatUsdCents(s.max_loss_usd)})
                  </dd>
                  <dt className="text-muted">expected loss</dt>
                  <dd className="font-mono">
                    {formatUsdCents(s.el_usd)}
                    {s.avg_loss_usd === null ? "" : ` (limit ${formatUsdCents(s.avg_loss_usd)})`}
                  </dd>
                  <dt className="text-muted">P(death), loss head</dt>
                  <dd className="font-mono">{formatPctInt(s.p_death)}</dd>
                  <dt className="text-muted">slippage bound</dt>
                  <dd className="font-mono">{(s.slippage_bps / 100).toFixed(1)}%</dd>
                  <dt className="text-muted">fee payer</dt>
                  <dd className="font-mono">{shortAddress(s.fee_payer)} (you)</dd>
                  <dt className="text-muted">simulation</dt>
                  <dd className="font-mono">
                    {prepared.sim.ok ? `ok · ${prepared.sim.unitsConsumed ?? "?"} CU` : "fails"}
                  </dd>
                  <dt className="text-muted">memo</dt>
                  <dd className="break-all font-mono text-xs">{s.memo}</dd>
                </dl>
                <p className="text-xs text-muted">Rug Actuary estimate, not financial advice.</p>
                {capMismatch ? (
                  <p role="alert" className="text-sm text-risk-high">
                    the cap moved since this page loaded ({formatUsdCents(expectedSStar ?? 0)} →{" "}
                    {formatUsdCents(s.s_star_usd)}). the buy uses the new cap.
                  </p>
                ) : null}
                {prepared.sim.error ? (
                  <p role="alert" className="text-sm text-risk-high">
                    {prepared.sim.error}
                  </p>
                ) : null}
                <Button
                  type="button"
                  size="lg"
                  className="border-[3px]"
                  disabled={!prepared.sim.ok || ape.isRunning}
                  onClick={() => ape.dispatch(prepared)}
                >
                  {ape.isRunning ? "check your wallet…" : `ape ${formatUsdCents(s.amount_usd)} (capped)`}
                </Button>
              </>
            ) : null}
            {ape.error ? (
              <p role="alert" className="text-sm text-risk-high">
                {errorText(ape.error)}
              </p>
            ) : null}
            {ape.data ? (
              <p className="text-sm">
                {ape.data.status === "confirmed"
                  ? "confirmed. "
                  : ape.data.status === "failed"
                    ? "the transaction failed on-chain. "
                    : "sent, not confirmed yet. "}
                <a
                  className="font-mono underline underline-offset-2"
                  href={`https://solscan.io/tx/${ape.data.signature}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  {shortAddress(ape.data.signature, 6, 6)}
                </a>
              </p>
            ) : null}
          </div>
        </div>
      )}
    </section>
  );
}
