/**
 * Wallet connect + "ape $X (capped)" (BUILD_SPEC §10.2). Lazy-loaded through <CappedBuy>.
 * Order: connect → build on the server (capped at S*, simulated there) → simulate again here → show the summary
 * → the user presses the capped CTA → wallet signs → send via /api/rpc → poll status.
 */
import { formatPctInt, formatUsdCents, shortAddress } from "@rug-actuary/core";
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

export type CappedBuyProps = { mint: string; defaultBudgetUsd?: number };

const ctaClass =
  "inline-flex h-12 items-center justify-center rounded-2xl border-[3px] border-text bg-accent px-6 font-bold text-accent-contrast shadow-[var(--shadow-sticker-ink,4px_4px_0_var(--text))] transition-transform duration-150 ease-out hover:-translate-y-0.5 active:translate-y-0.5 disabled:cursor-not-allowed disabled:opacity-60";
const ghostClass =
  "inline-flex h-10 items-center justify-center rounded-2xl border-2 border-dashed border-text px-4 text-sm font-medium text-text hover:bg-surface-2 disabled:opacity-60";

function errorText(e: unknown): string {
  if (e instanceof BuyFlowError) return e.message;
  if (e instanceof Error && /reject|denied|cancel/i.test(e.message))
    return "you declined in the wallet. nothing was sent.";
  return "something went wrong. nothing was sent unless a signature is shown below.";
}

type Prepared = { built: Built; sim: SimulationView };
type Sent = { signature: string; status: Confirmation };

export default function CappedBuyPanel({ mint, defaultBudgetUsd = 25 }: CappedBuyProps) {
  const client = getWalletClient();
  const ready = useIsWalletReady(client);
  const wallets = useWallets(client);
  const connected = useConnectedWallet(client);
  const connect = useConnect(client);
  const disconnect = useDisconnect(client);
  const [budget, setBudget] = useState(String(defaultBudgetUsd));
  const budgetId = useId();
  const statusId = useId();

  const account = connected ? address(connected.account.address) : null;
  const canV0 = connected?.supportedTransactionVersions.has(0) ?? false;

  const prepare = useAction(async (_signal: AbortSignal, budgetUsd: number): Promise<Prepared> => {
    if (!account) throw new BuyFlowError("connect a wallet first");
    const built = await requestBuild({ mint, account, budgetUsd });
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

  const budgetNum = Number(budget);
  const budgetValid = Number.isFinite(budgetNum) && budgetNum >= 1 && budgetNum <= 1000;
  const prepared = prepare.data;
  const s = prepared?.built.summary;

  return (
    <section
      aria-labelledby={`${statusId}-title`}
      className="rounded-3xl border-[3px] border-text bg-surface p-5 text-text md:p-6"
    >
      <h2 id={`${statusId}-title`} className="text-lg font-extrabold tracking-tight">
        ape with a cap
      </h2>
      <p className="mt-1 text-sm text-muted">
        we never build a buy above the max size for your risk budget. you sign in your own wallet.
      </p>

      {!ready ? (
        <p className="mt-4 text-sm text-muted">looking for wallets…</p>
      ) : !connected ? (
        <div className="mt-4">
          {wallets.length === 0 ? (
            <p className="text-sm text-muted">
              no solana wallet found. install a wallet-standard wallet (phantom, solflare, backpack) and reload.
            </p>
          ) : (
            <ul className="flex flex-wrap gap-3">
              {wallets.map((w) => (
                <li key={w.name}>
                  <button
                    type="button"
                    className={ghostClass}
                    disabled={connect.isRunning}
                    onClick={() => connect.dispatch(w)}
                  >
                    connect {w.name.toLowerCase()}
                  </button>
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
        <div className="mt-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span>
              connected <span className="font-mono">{shortAddress(connected.account.address)}</span>
            </span>
            <button
              type="button"
              className="text-sm underline underline-offset-2"
              onClick={() => disconnect.dispatch()}
            >
              disconnect
            </button>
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
              if (budgetValid) prepare.dispatch(budgetNum);
            }}
          >
            <label htmlFor={budgetId} className="flex flex-col gap-1 text-sm">
              risk budget (usd, 1–1000)
              <input
                id={budgetId}
                inputMode="decimal"
                type="number"
                min={1}
                max={1000}
                step="any"
                required
                value={budget}
                onChange={(e) => setBudget(e.target.value)}
                className="h-10 w-32 rounded-2xl border-2 border-text bg-surface px-3 font-mono"
              />
            </label>
            <button type="submit" className={ghostClass} disabled={!budgetValid || !canV0 || prepare.isRunning}>
              {prepare.isRunning ? "pricing…" : "get capped quote"}
            </button>
          </form>

          <div id={statusId} aria-live="polite" className="space-y-3">
            {prepare.error ? (
              <p role="alert" className="text-sm text-risk-high">
                {errorText(prepare.error)}
              </p>
            ) : null}
            {s && prepared ? (
              <>
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-2xl border-2 border-text bg-surface-2 p-4 text-sm">
                  <dt className="text-muted">max size (S*)</dt>
                  <dd className="font-mono">{formatUsdCents(s.s_star_usd)}</dd>
                  <dt className="text-muted">you put in</dt>
                  <dd className="font-mono">
                    {formatUsdCents(s.amount_usd)} ≈ {(Number(s.in_lamports) / 1e9).toFixed(4)} SOL
                  </dd>
                  <dt className="text-muted">expected loss</dt>
                  <dd className="font-mono">{formatUsdCents(s.el_usd)}</dd>
                  <dt className="text-muted">if it dies</dt>
                  <dd className="font-mono">≈ {formatUsdCents(s.tail_usd)}</dd>
                  <dt className="text-muted">P(dead at day 7)</dt>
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
                {prepared.sim.error ? (
                  <p role="alert" className="text-sm text-risk-high">
                    {prepared.sim.error}
                  </p>
                ) : null}
                <button
                  type="button"
                  className={ctaClass}
                  disabled={!prepared.sim.ok || ape.isRunning}
                  onClick={() => ape.dispatch(prepared)}
                >
                  {ape.isRunning ? "check your wallet…" : `ape ${formatUsdCents(s.amount_usd)} (capped)`}
                </button>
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
