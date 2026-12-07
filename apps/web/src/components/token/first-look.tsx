/**
 * First look card (not committed): live pool facts, our scope checklist, when the first forecast could happen, and
 * the hour-1 cohort base rate. Shown on /t/:mint when there is no forecast yet. Never a forecast for the token.
 */
import {
  assessFirstLook,
  type CheckStatus,
  type FirstLookPool,
  type FirstLookResponse,
  formatAge,
  formatPctInt,
  formatUsd,
  shortAddress,
} from "@rug-actuary/core";
import { useQuery } from "@tanstack/react-query";
import { Check, CircleHelp, Clock, RefreshCw, X } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { FIRST_LOOK_MIN_REFRESH_MS, firstLookQuery } from "@/lib/first-look-api";
import { ApiError } from "@/lib/token-api";
import { cn } from "@/lib/utils";
import { Card, EstimateTag, Sticker } from "./ui";

/** Wall clock in unix seconds, ticking once a second (display only: never triggers a fetch). */
function useNowS(): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(id);
  }, []);
  return now;
}

const hhmm = (unix: number) => `${new Date(unix * 1000).toISOString().slice(11, 16)} UTC`;
const hhmmss = (unix: number) => `${new Date(unix * 1000).toISOString().slice(11, 19)} UTC`;
const usdOrDash = (v: number | null) => (v === null ? "—" : formatUsd(v));
const countOrDash = (v: number | null) => (v === null ? "—" : new Intl.NumberFormat("en-US").format(v));
const DEX_LABEL: Record<string, string> = {
  pumpswap: "PumpSwap",
  "meteora-damm-v2": "Meteora DAMM v2",
  "pump-fun": "pump.fun bonding curve",
};
const dexLabel = (dex: string) => DEX_LABEL[dex] ?? dex;

/** Word + icon per status: never color alone. */
const STATUS: Record<CheckStatus, { word: string; icon: ReactNode; className: string }> = {
  pass: { word: "pass", icon: <Check aria-hidden className="size-4" />, className: "bg-accent text-accent-contrast" },
  fail: { word: "fail", icon: <X aria-hidden className="size-4" />, className: "bg-sticker-pink text-ink" },
  unknown: { word: "can't tell", icon: <CircleHelp aria-hidden className="size-4" />, className: "bg-surface-2" },
  pending: { word: "waiting", icon: <Clock aria-hidden className="size-4" />, className: "bg-sticker-yellow text-ink" },
};

export function FirstLookSkeleton() {
  return (
    <div
      role="status"
      aria-label="Loading the first look"
      className="h-[44rem] animate-pulse rounded-lg border-2 border-border bg-surface-2 md:rounded-xl"
    />
  );
}

/** True for answers that mean "no first look here" (no pool on CoinGecko, replay mode): the caller shows its notice. */
export const isNoFirstLook = (err: unknown) =>
  err instanceof ApiError && (err.code === "not_found" || err.code === "replay");

/** Fetches the first look. The no-pool / replay answers render nothing: the caller shows its coverage notice. */
export function FirstLook({ mint }: { mint: string }) {
  const q = useQuery(firstLookQuery(mint));
  if (q.isPending) return <FirstLookSkeleton />;
  if (q.isError) {
    const err = q.error;
    if (isNoFirstLook(err)) return null;
    const title =
      err instanceof ApiError && (err.code === "budget" || err.code === "daily_limit")
        ? "out of first looks for today"
        : err instanceof ApiError && err.status === 429
          ? "slow down a sec"
          : "live pool data unavailable";
    return (
      <Card shadow="cyan" role="alert">
        <Sticker>first look</Sticker>
        <h2 className="mt-4 text-lg font-extrabold tracking-tight">{title}</h2>
        <p className="mt-2 text-sm">{err.message}</p>
        <Button type="button" variant="outline" className="mt-4 min-h-11" onClick={() => void q.refetch()}>
          try again
        </Button>
      </Card>
    );
  }
  return (
    <FirstLookCard
      data={q.data}
      fetchedAtMs={q.dataUpdatedAt}
      refreshing={q.isFetching}
      onRefresh={() => void q.refetch()}
    />
  );
}

export function FirstLookCard({
  data,
  fetchedAtMs,
  refreshing,
  onRefresh,
}: {
  data: FirstLookResponse;
  fetchedAtMs: number;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const now = useNowS();
  // Re-assessed on the client clock, so the age ticks and "waiting" items turn over at the decision point.
  const a = assessFirstLook(data.pool, data.mint, now);
  const p = data.pool;
  const waitS = Math.max(0, Math.ceil((fetchedAtMs + FIRST_LOOK_MIN_REFRESH_MS - Date.now()) / 1000));
  const outOfDex = a.checks.some((c) => c.item === "dex" && c.status === "fail");

  return (
    <Card shadow="cyan" aria-labelledby="first-look-title">
      <div className="flex flex-wrap items-center gap-3">
        <Sticker>first look · not a forecast</Sticker>
        {data.synthetic ? (
          <span className="rounded-full border-2 border-border bg-surface-2 px-3 py-1 font-mono text-xs">
            synthetic demo pool
          </span>
        ) : null}
      </div>
      <h2 id="first-look-title" className="mt-4 text-lg font-extrabold tracking-tight">
        what we can see right now
      </h2>
      <p className="mt-1 text-sm text-muted">
        live pool facts and our scope rules. no death odds before hour 1: the protocol fixes forecasts at 1, 6, 24 and
        72 h after pool creation.
      </p>

      <dl className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-3">
        <Fact label="pool age" value={formatAge(a.age_s)} />
        <Fact label="dex" value={dexLabel(p.dex)} />
        <Fact label="quote" value={p.quote_symbol ?? (p.quote_mint ? shortAddress(p.quote_mint) : "—")} />
        <Fact label="reserve" value={usdOrDash(p.reserve_usd)} />
        <Fact label="trades 1 h / 6 h" value={`${countOrDash(p.tx_h1)} / ${countOrDash(p.tx_h6)}`} wide />
        <Fact label="volume 1 h / 6 h" value={`${usdOrDash(p.vol_h1_usd)} / ${usdOrDash(p.vol_h6_usd)}`} wide />
      </dl>

      <div
        data-testid="first-look-verdict"
        className={cn(
          "mt-5 rounded-md border-2 border-border p-4",
          a.verdict === "on_track" ? "bg-surface-2" : "bg-surface",
        )}
      >
        {a.next_point && !outOfDex ? (
          <p className="font-extrabold">
            {a.verdict === "on_track" ? "first forecast at " : "next decision point at "}
            <span className="font-mono">{hhmm(a.next_point.at)}</span> (hour {a.next_point.offset_h})
            {a.verdict === "on_track" ? " if it passes" : ""}
          </p>
        ) : null}
        <p className={a.next_point && !outOfDex ? "mt-1 text-sm" : "font-extrabold"}>{a.verdict_text}</p>
      </div>

      <h3 className="mt-6 text-base font-extrabold">scope checklist</h3>
      <p className="text-sm text-muted">
        read from live GeckoTerminal counters, so this is not the exact scope check: we redo it with our own trade count
        at the decision point.
      </p>
      <ul className="mt-3 space-y-2">
        {a.checks.map((c) => {
          const s = STATUS[c.status];
          return (
            <li key={c.item} className="flex items-start gap-3" data-testid={`check-${c.item}`}>
              <span
                className={cn(
                  "inline-flex min-w-[6.5rem] shrink-0 items-center gap-1 rounded-full border-2 border-border px-2 py-0.5 text-xs font-bold",
                  s.className,
                )}
              >
                {s.icon}
                {s.word}
              </span>
              <span className="text-sm">
                <span className="font-bold">{c.label}</span>
                <span className="block text-muted">{c.detail}</span>
              </span>
            </li>
          );
        })}
      </ul>

      <BaseRate rate={data.base_rate} />

      {data.other_pools.length > 0 ? (
        <div className="mt-5 text-sm">
          <p className="font-bold">other pools of this token</p>
          <ul className="mt-1 space-y-1 text-muted">
            {data.other_pools.map((o: FirstLookPool) => (
              <li key={o.address} className="font-mono text-xs">
                {dexLabel(o.dex)} · {shortAddress(o.address)} · reserve {usdOrDash(o.reserve_usd)}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <p
        data-testid="first-look-not-committed"
        className="mt-5 rounded-md border-2 border-dashed border-border p-3 text-sm font-bold"
      >
        not committed on Solana, not in the track record. nothing on this card is a forecast.
      </p>

      <div className="mt-5 flex flex-wrap items-center gap-3">
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          onClick={onRefresh}
          disabled={refreshing || waitS > 0}
        >
          <RefreshCw aria-hidden className={cn("size-4", refreshing && "motion-safe:animate-spin")} />
          {refreshing ? "refreshing…" : waitS > 0 ? `refresh in ${waitS} s` : "refresh"}
        </Button>
        <span className="font-mono text-xs text-muted">
          pool data fetched {hhmmss(data.fetched_at)} · pool {shortAddress(p.address)}
        </span>
      </div>
      <p className="mt-4 text-xs text-muted">
        <a
          className="inline-block py-2.5 underline underline-offset-2 hover:text-text"
          href="https://www.coingecko.com/en/api"
        >
          Data provided by CoinGecko
        </a>
        {" · "}
        <a
          className="inline-block py-2.5 underline underline-offset-2 hover:text-text"
          href="https://www.geckoterminal.com"
        >
          On-chain data provided by GeckoTerminal
        </a>
      </p>
    </Card>
  );
}

function Fact({ label, value, wide = false }: { label: string; value: string; wide?: boolean }) {
  return (
    <div className={`rounded-md border-2 border-border bg-surface p-3${wide ? " col-span-2 sm:col-span-1" : ""}`}>
      <dt className="font-mono text-xs text-muted">{label}</dt>
      <dd className="mt-1 font-mono text-base font-bold tabular-nums">{value}</dd>
    </div>
  );
}

function BaseRate({ rate }: { rate: FirstLookResponse["base_rate"] }) {
  return (
    <div data-testid="first-look-base-rate" className="mt-6 rounded-md border-2 border-border bg-surface-2 p-4">
      <p className="text-sm font-bold">pools we forecast at hour 1</p>
      {rate.rate === null ? (
        <p className="mt-1 text-sm">
          not enough resolved records yet (n = {rate.n}, we show a rate from n = {rate.min_n}).
        </p>
      ) : (
        <p className="mt-1 text-sm">
          <span className="font-mono text-2xl font-extrabold">{formatPctInt(rate.rate)}</span> were dead within {rate.h}{" "}
          h (n = {rate.n}, {rate.dead} dead)
        </p>
      )}
      <p className="mt-1 text-xs text-muted">
        {rate.note}.
        {rate.rate !== null ? (
          <>
            {" "}
            <EstimateTag />
          </>
        ) : null}
      </p>
    </div>
  );
}
