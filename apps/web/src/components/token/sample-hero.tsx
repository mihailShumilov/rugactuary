import { ESTIMATE_LABEL, formatPctInt } from "@rug-actuary/core";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { cn } from "@/lib/utils";
import { ShareCardView } from "./share-card";
import { riskOf, Sticker } from "./ui";
import { usePointerTilt } from "./use-tilt";

/**
 * Invented numbers for an invented token. Nothing here is read from the API and "$EXAMPLE" is not a real ticker; the
 * card is labelled as a sample everywhere it appears. Tail is the loss if the token dies, at the sample max size.
 */
const SAMPLE = {
  ticker: "$EXAMPLE",
  maxLoss: 50,
  // From core sizePosition with p 0.44, LGD 0.85, LGD_p90 0.97, Ls 0.15, reserve_t0 $40k, fee 0.25%, T $50, B not
  // set (ADR 005 rev. 2), so the sample obeys the real sizing rule: max size = max loss (S ≤ T), and EL and the
  // bad-death (90th pct) loss are core's EL(50) and Tail(50).
  maxSize: 50,
  el: 23.16,
  tail: 48.51,
  heads: [
    { h: 24, label: "24 h", p: 0.21 },
    { h: 72, label: "72 h", p: 0.44 },
    { h: 168, label: "7 d", p: 0.58 },
  ],
} as const;

const usd = (x: number) => `$${x.toFixed(2)}`;

/** The landing page's full example of a report: foil ink card, tail sticker, share-card sticker. */
export function SampleHero() {
  const [h, setH] = useState<number>(72);
  const head = SAMPLE.heads.find((x) => x.h === h) ?? SAMPLE.heads[1];
  const tiltRef = usePointerTilt<HTMLElement>();
  const risk = riskOf(head.p);
  return (
    <section aria-labelledby="sample-title" className="mt-16">
      <h2 id="sample-title" className="sr-only">
        Sample report
      </h2>
      <div className="grid items-start gap-8 lg:grid-cols-12">
        <article
          ref={tiltRef}
          className="foil-border holo-edge tilt relative rounded-lg border-4 border-transparent bg-ink p-4 text-on-ink shadow-sticker-pink-sm md:rounded-xl md:p-6 md:shadow-sticker-pink lg:col-span-8"
        >
          <div className="flex flex-wrap items-start justify-between gap-4">
            <Sticker>sample numbers, not a live token</Sticker>
            <span className="rounded-full border-2 border-on-ink px-3 py-1 font-mono text-sm">{SAMPLE.ticker}</span>
          </div>
          <div role="tablist" aria-label="Sample forecast horizon" className="mt-5 flex gap-2">
            {SAMPLE.heads.map((x) => (
              <button
                key={x.h}
                role="tab"
                type="button"
                aria-selected={x.h === h}
                onClick={() => setH(x.h)}
                className={cn(
                  "rounded-full border-2 border-on-ink px-4 py-1 font-mono text-sm font-medium",
                  x.h === h ? "bg-on-ink text-ink" : "bg-transparent text-on-ink hover:bg-on-ink/15",
                )}
              >
                {x.label}
              </button>
            ))}
          </div>
          <p className="mt-6 text-base text-on-ink/80">chance it's dead at hour {head.h}</p>
          <div className="flex flex-wrap items-end gap-x-6 gap-y-2">
            <p className="holo-text font-extrabold leading-[0.85] tracking-[-0.06em] tabular-nums text-[112px] sm:text-[140px] md:text-[160px]">
              <span aria-hidden>{formatPctInt(head.p)}</span>
              <span className="sr-only">
                {formatPctInt(head.p)} chance it is dead at hour {head.h} (sample), {risk.word}
              </span>
            </p>
            <div className="mb-2 w-full max-w-[22rem] rotate-2 rounded-md border-2 border-sticker-ink bg-sticker-pink p-4 text-ink sm:w-auto">
              <p className="text-base font-extrabold">
                in a bad death (90th pct) <span className="whitespace-nowrap">you lose ≈</span>
              </p>
              <p className="font-mono text-4xl font-bold leading-tight">{usd(SAMPLE.tail)}</p>
              <p className="mt-1 text-sm font-bold">expected loss {usd(SAMPLE.el)}</p>
              <p className="mt-1 text-sm">
                at max size {usd(SAMPLE.maxSize)} for a {usd(SAMPLE.maxLoss)} max loss if it dies · {ESTIMATE_LABEL}
              </p>
            </div>
          </div>
          <p className="mt-4 flex flex-wrap items-center gap-x-3 text-sm">
            <span className="font-mono text-on-ink/80">{ESTIMATE_LABEL} · sample</span>
            <span className={cn("font-bold", risk.text)}>{risk.word}</span>
          </p>
        </article>

        <div className="flex flex-col gap-6 lg:col-span-4">
          <ShareCardView label={`${SAMPLE.ticker} · sample`} p={head.p} h={head.h} />
          <p className="text-sm text-muted">
            every report ends in a card like this one. paste a mint above to get the real numbers, or read the{" "}
            <Link to="/track-record" className="text-link underline underline-offset-2">
              committed track record
            </Link>
            .
          </p>
        </div>
      </div>
    </section>
  );
}
