import { ESTIMATE_LABEL, formatPct1, formatPctInt, NOT_VALIDATED_NOTE } from "@rug-actuary/core";
import { useState } from "react";
import type { OkReport } from "@/lib/token-api";
import { cn } from "@/lib/utils";
import { Card, formatTime, InfoPop, riskOf, Sticker } from "./ui";

const PILL: Record<number, string> = { 24: "24 h", 72: "72 h", 168: "7 d" };

/** Ink card, holo number, rotated risk sticker, head pills. The horizon is always stated as an end state. */
export function RiskHero({ report, xray }: { report: OkReport; xray: boolean }) {
  const [h, setH] = useState<number>(report.primary_h);
  const head = report.heads.find((x) => x.h === h) ?? report.heads[1];
  if (!head) return null;
  const risk = riskOf(head.p_death);
  return (
    <Card tone="ink" shadow="pink" aria-labelledby="hero-title" className="relative overflow-hidden">
      <h2 id="hero-title" className="sr-only">
        Rug risk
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
        <Sticker>{risk.word}</Sticker>
      </div>

      <div role="tabpanel" aria-live="polite">
        <p className="mt-6 text-base text-on-ink/80">chance it's {head.end_state}</p>
        <p className="holo-text font-extrabold leading-[0.9] tracking-[-0.05em] text-[96px] md:text-[160px]">
          <span aria-hidden>{formatPctInt(head.p_death)}</span>
          <span className="sr-only">
            {formatPctInt(head.p_death)} chance it is {head.end_state}, {risk.word}
          </span>
        </p>
        <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
          <span className="font-mono text-on-ink/80">{ESTIMATE_LABEL}</span>
          <InfoPop label="Where this number comes from">
            <p>
              Model: {report.model.hash.slice(0, 12)}… ({report.model.kind})
            </p>
            <p>Commit batch: {report.receipt.batch_id}</p>
            <p>Features: F1 as of {formatTime(report.t0)}, stored with the forecast.</p>
          </InfoPop>
          <span className={cn("font-bold", risk.text)}>{risk.word}</span>
        </div>
        <ul className="mt-3 space-y-1 text-sm text-on-ink/80">
          <li>
            base rate for lookalikes (baseline A):{" "}
            <span className="font-mono">{head.p_a === null ? "n/a" : formatPct1(head.p_a)}</span>
          </li>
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
