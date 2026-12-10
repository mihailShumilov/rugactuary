import {
  ESTIMATE_LABEL,
  formatPct1,
  formatPctInt,
  formatPDeath,
  formatUsd,
  type LevelRecord,
  NOT_VALIDATED_NOTE,
} from "@rug-actuary/core";
import { useEffect, useRef, useState } from "react";
import type { OkReport } from "@/lib/token-api";
import { cn } from "@/lib/utils";
import { Card, formatTime, InfoPop, riskOf, Sticker } from "./ui";
import { usePointerTilt } from "./use-tilt";

const PILL: Record<number, string> = { 24: "24 h", 72: "72 h", 168: "7 d" };
const usd2 = (x: number) => (x >= 10_000 ? formatUsd(x) : `$${x.toFixed(2)}`);

/** Counts a number up to `target` over ~700 ms (ease-out). Reduced motion: jumps straight to the target. */
function useCountUp(target: number): number {
  const [shown, setShown] = useState(target);
  const from = useRef(0);
  const first = useRef(true);
  useEffect(() => {
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const start = first.current ? 0 : from.current;
    first.current = false;
    if (reduce) {
      from.current = target;
      setShown(target);
      return;
    }
    let raf = 0;
    const t0 = performance.now();
    const tick = (now: number) => {
      const k = Math.min(1, (now - t0) / 700);
      const v = start + (target - start) * (1 - (1 - k) ** 3);
      from.current = v;
      setShown(v);
      if (k < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [target]);
  return shown;
}

/** The risk number is the poster: ink card, 160 px holo %, rotated risk sticker, pink "if it dies" sticker. */
export function RiskHero({ report, xray }: { report: OkReport; xray: boolean }) {
  const [h, setH] = useState<number>(report.primary_h);
  const head = report.heads.find((x) => x.h === h) ?? report.heads[1];
  const p = head?.p_death ?? 0;
  const counted = useCountUp(p);
  const tiltRef = usePointerTilt<HTMLElement>();
  if (!head) return null;
  // A placeholder head (rates model copying its 24 h table) is not an estimate for this horizon: no risk word.
  const placeholder = head.placeholder !== null;
  const riskWord = placeholder ? "base-rate placeholder" : riskOf(p).word;
  const s = report.sizing;
  return (
    <Card
      ref={tiltRef}
      tone="ink"
      shadow="pink"
      aria-labelledby="hero-title"
      className="foil-border holo-edge tilt relative border-4 border-transparent"
    >
      <h2 id="hero-title" className="sr-only">
        Death risk
      </h2>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div role="tablist" aria-label="Forecast horizon" className="flex gap-2">
          {report.heads.map((x) => (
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
              {PILL[x.h]}
            </button>
          ))}
        </div>
        <Sticker className="sticker-settle text-base">{riskWord}</Sticker>
      </div>

      <div role="tabpanel" aria-live="polite">
        <p className="mt-6 text-base text-on-ink/80">chance it's {head.end_state}</p>
        <div className="flex flex-wrap items-end gap-x-6 gap-y-2">
          <p className="holo-text grid font-extrabold leading-[0.85] tracking-[-0.06em] tabular-nums text-[112px] sm:text-[140px] md:text-[160px]">
            {/* The final value is an invisible sizer, so the count-up never changes the box. */}
            <span aria-hidden className="invisible col-start-1 row-start-1">
              {formatPDeath(p)}
            </span>
            <span aria-hidden className="col-start-1 row-start-1">
              {formatPDeath(counted)}
            </span>
            <span className="sr-only">
              {formatPDeath(p)} chance it is {head.end_state}, {riskWord}
            </span>
          </p>
          {s.available ? (
            <div className="sticker-settle mb-2 w-full max-w-[22rem] rotate-2 rounded-md border-2 border-sticker-ink bg-sticker-pink p-4 text-ink [--sticker-rot:2deg] sm:w-auto">
              <p className="text-base font-extrabold">
                in a bad death (90th pct) <span className="whitespace-nowrap">you lose ≈</span>
              </p>
              <p className="font-mono text-4xl font-bold leading-tight">{usd2(s.tail_at_s_star)}</p>
              <p className="mt-1 text-sm font-bold">expected loss {usd2(s.el_at_s_star)}</p>
              <p className="mt-1 text-sm">
                at max size {usd2(s.s_star)} for a {usd2(s.tail_limit_usd)} max loss · {ESTIMATE_LABEL}
              </p>
            </div>
          ) : null}
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
          <span className="font-mono text-on-ink/80">{ESTIMATE_LABEL}</span>
          <InfoPop label="Where this number comes from">
            <p>
              Model: {report.model.hash.slice(0, 12)}… ({report.model.kind})
            </p>
            <p>Commit batch: {report.receipt.batch_id}</p>
            <p>Features: F1 as of {formatTime(report.t0)}, stored with the forecast.</p>
          </InfoPop>
        </div>
        <ul className="mt-3 space-y-1 text-sm text-on-ink/80">
          <li>
            base rate for lookalikes (baseline A):{" "}
            <span className="font-mono">{head.p_a === null ? "n/a" : formatPct1(head.p_a)}</span>
          </li>
          {head.level_record ? (
            <LevelRecordLine r={head.level_record} p={head.p_death} endState={head.end_state} />
          ) : null}
          {head.placeholder ? <li>placeholder head: {head.placeholder}.</li> : null}
          {head.caveat ? <li>{head.caveat}</li> : null}
          {!head.caveat && head.h !== 168 ? (
            <li>{NOT_VALIDATED_NOTE} until the committed track record resolves.</li>
          ) : null}
        </ul>
      </div>
      {xray ? (
        <p className="mt-4 rounded-md border-2 border-dashed border-on-ink/60 p-2 font-mono text-xs text-on-ink/80">
          x-ray: record {head.record_id} · model {report.model.hash.slice(0, 12)}… · t0 {formatTime(report.t0)}
        </p>
      ) : null}
      {report.model.note ? <p className="mt-3 text-xs text-on-ink/80">{report.model.note}</p> : null}
    </Card>
  );
}

/**
 * "How this level has done so far": resolved records of the same model and head near this probability. Interim and
 * descriptive (protocol §7); says plainly when the observed rate is outside what the number claims.
 */
function LevelRecordLine({ r, p, endState }: { r: LevelRecord; p: number; endState: string }) {
  const rate = r.dead / r.n;
  const off = p < r.ci_lo || p > r.ci_hi;
  return (
    <li data-testid="level-record">
      track record at this level so far: of {r.n.toLocaleString("en-US")} resolved tokens this model put at{" "}
      {r.p_hi >= 1 ? `${formatPctInt(r.p_lo)} or more` : `${formatPct1(r.p_lo)}–${formatPct1(r.p_hi)}`},{" "}
      {r.dead.toLocaleString("en-US")} were {endState} (<span className="font-mono">{formatPct1(rate)}</span>, 95%
      interval {formatPct1(r.ci_lo)}–{formatPct1(r.ci_hi)}). interim, descriptive; not the 15 Dec test.
      <span className="mt-1 block">
        {off ? (
          <strong>
            so far this level has been {rate > p ? "too low" : "too high"}: read it as about {formatPct1(rate)}.
          </strong>
        ) : (
          "consistent with the number so far."
        )}
      </span>
    </li>
  );
}
