import { ESTIMATE_LABEL, formatPDeath, shortAddress } from "@rug-actuary/core";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { latestQuery } from "@/lib/token-api";
import { cn } from "@/lib/utils";
import { riskOf, Sticker } from "./ui";
import { usePointerTilt } from "./use-tilt";

/**
 * The newest committed forecast when /api/latest has one; otherwise invented numbers for an invented token, labelled
 * "example" and consistent with the live model (M1 states >= 98% for nearly every row). Nothing in the example is read
 * from the API and "$EXAMPLE" is not a real ticker. Tail is the loss if the token dies, at the example max size.
 */
const EXAMPLE = {
  ticker: "$EXAMPLE",
  maxLoss: 50,
  // From core sizeFromPrediction with p 0.99, LGD 0.85, LGD_p90 0.97, Ls 0.15, reserve_t0 $40k, fee 0.25%, T $50, B
  // not set (ADR 005 rev. 2): max size = max loss (S <= T); EL and bad-death (90th pct) loss are core's EL(50), Tail(50).
  maxSize: 50,
  el: 42.23,
  tail: 48.51,
  h: 24,
  p: 0.99,
} as const;

const usd = (x: number) => `$${x.toFixed(2)}`;
const HEAD_LABEL: Record<number, string> = { 24: "24 h", 72: "72 h", 168: "7 d" };

/** The landing page's report card: foil ink card, tail sticker. Live newest forecast, or a labelled example. */
export function SampleHero() {
  const tiltRef = usePointerTilt<HTMLElement>();
  const latest = useQuery(latestQuery);
  // Demo (fixtures) rows are synthetic: never present them as a committed forecast.
  const live =
    latest.data?.mode !== "live"
      ? null
      : (latest.data.rows.find((r) => r.p_death !== null && r.placeholder === null) ?? null);
  const p = live?.p_death ?? EXAMPLE.p;
  const h = live?.h ?? EXAMPLE.h;
  const risk = riskOf(p);
  return (
    <section aria-labelledby="sample-title">
      <h2 id="sample-title" className="sr-only">
        {live ? "Newest forecast" : "Example report"}
      </h2>
      <article
        ref={tiltRef}
        className="foil-border holo-edge tilt relative rounded-lg border-4 border-transparent bg-ink p-4 text-on-ink shadow-sticker-pink-sm md:rounded-xl md:p-6 md:shadow-sticker-pink"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <Sticker>{live ? "newest committed forecast" : "example numbers, not a live token"}</Sticker>
          <span className="rounded-full border-2 border-on-ink px-3 py-1 font-mono text-sm">
            {live ? (live.symbol ?? shortAddress(live.mint)) : EXAMPLE.ticker}
          </span>
        </div>
        <p className="mt-4 inline-block rounded-full border-2 border-on-ink bg-on-ink px-4 py-1 font-mono text-sm font-medium text-ink">
          {HEAD_LABEL[h] ?? `${h} h`}
        </p>
        <p className="mt-4 text-base text-on-ink/80">chance it's dead at hour {h}</p>
        <p className="holo-text font-extrabold leading-[0.85] tracking-[-0.06em] tabular-nums text-[112px] sm:text-[128px]">
          <span aria-hidden>{formatPDeath(p)}</span>
          <span className="sr-only">
            {formatPDeath(p)} chance it is dead at hour {h} ({live ? "newest forecast" : "example"}), {risk.word}
          </span>
        </p>
        <div className="mt-3 rotate-1 rounded-md border-2 border-sticker-ink bg-sticker-pink p-4 text-ink">
          {live ? (
            <>
              <p className="text-base font-extrabold">expected loss, bad-death loss and max size</p>
              <p className="mt-1 text-sm">
                are on its{" "}
                <Link to="/t/$mint" params={{ mint: live.mint }} className="font-bold underline underline-offset-2">
                  token page
                </Link>
                , sized for your own max loss.
              </p>
            </>
          ) : (
            <>
              <p className="text-base font-extrabold">
                in a bad death (90th pct) <span className="whitespace-nowrap">you lose ≈</span>
              </p>
              <p className="font-mono text-4xl font-bold leading-tight">{usd(EXAMPLE.tail)}</p>
              <p className="mt-1 text-sm font-bold">expected loss {usd(EXAMPLE.el)}</p>
              <p className="mt-1 text-sm">
                at max size {usd(EXAMPLE.maxSize)} for a {usd(EXAMPLE.maxLoss)} max loss if it dies · {ESTIMATE_LABEL}
              </p>
            </>
          )}
        </div>
        <p className="mt-4 flex flex-wrap items-center gap-x-3 text-sm">
          <span className="font-mono text-on-ink/80">
            {ESTIMATE_LABEL} · {live ? "committed on Solana" : "example"}
          </span>
          <span className={cn("font-bold", risk.text)}>{risk.word}</span>
        </p>
      </article>
      <p className="mt-4 text-sm text-muted">
        every report looks like this and ends in a shareable odds card. paste a mint to get the real numbers, or read
        the{" "}
        <Link to="/track-record" className="text-link underline underline-offset-2">
          committed track record
        </Link>
        .
      </p>
    </section>
  );
}
