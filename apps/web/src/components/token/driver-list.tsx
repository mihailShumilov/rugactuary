import { type F1Feature, FEATURE_META, formatFeatureValue } from "@rug-actuary/core";
import type { OkReport } from "@/lib/token-api";
import { Card, CardTitle } from "./ui";

type Driver = Extract<OkReport["drivers"], { kind: "features" }>["items"][number];

/** Survivor median, dead median and this token on one track, so the distance to "dead" is visible at a glance. */
function Dumbbell({ d }: { d: Driver }) {
  const kind = FEATURE_META[d.feature as F1Feature]?.kind ?? "num";
  const fmt = (v: number) => formatFeatureValue(kind, v);
  const value = d.value ?? d.dead_median;
  const lo = Math.min(d.survivor_median, d.dead_median, value);
  const hi = Math.max(d.survivor_median, d.dead_median, value);
  const pad = (hi - lo || 1) * 0.08;
  const x = (v: number) => 12 + ((v - (lo - pad)) / (hi - lo + 2 * pad)) * 276;
  return (
    <div>
      <svg
        viewBox="0 0 300 28"
        role="img"
        aria-label={`${d.label}: survivors median ${fmt(d.survivor_median)}, dead tokens median ${fmt(d.dead_median)}, this token ${fmt(value)}`}
        className="mt-2 h-7 w-full"
      >
        <line x1={x(d.survivor_median)} x2={x(d.dead_median)} y1={14} y2={14} strokeWidth={4} className="stroke-text" />
        <circle cx={x(d.survivor_median)} cy={14} r={7} strokeWidth={3} className="fill-risk-low stroke-text" />
        <circle cx={x(d.dead_median)} cy={14} r={7} strokeWidth={3} className="fill-risk-high stroke-text" />
        <path
          d={`M${x(value)},3 L${x(value) + 7},14 L${x(value)},25 L${x(value) - 7},14 Z`}
          strokeWidth={3}
          strokeLinejoin="round"
          className="fill-sticker-yellow stroke-text"
        />
      </svg>
      <p className="flex flex-wrap gap-x-4 font-mono text-xs text-muted">
        <span>survivors {fmt(d.survivor_median)}</span>
        <span>dead {fmt(d.dead_median)}</span>
        <span className="font-bold text-text">this token {fmt(value)}</span>
      </p>
    </div>
  );
}

/** Which group this token's value sits closer to, by distance to each group's median. Plain words, no jargon. */
function resemblance(d: Driver): string {
  const value = d.value ?? d.dead_median;
  const toDead = Math.abs(value - d.dead_median);
  const toSurvivors = Math.abs(value - d.survivor_median);
  if (toDead === toSurvivors) return "sits between dead tokens and survivors";
  return toDead < toSurvivors ? "looks more like past dead tokens" : "looks more like past survivors";
}

/** "red flags": where this token sits closest to past dead tokens. Comparison, not causation. */
export function DriverList({ drivers }: { drivers: OkReport["drivers"] }) {
  return (
    <Card shadow="cyan" aria-labelledby="drivers-title">
      <CardTitle id="drivers-title">red flags</CardTitle>
      <p className="mt-1 text-sm text-muted">{drivers.caveat}</p>
      {drivers.kind === "features" ? (
        <ul className="mt-4 space-y-3">
          {drivers.items.map((d) => (
            <li key={d.feature} className="rounded-md border-2 border-border bg-surface-2 p-3 text-sm">
              <span className="font-bold">{d.label}</span>
              <Dumbbell d={d} />
              <span className="mt-1 block font-bold">{resemblance(d)}</span>
              <span className="block font-mono text-xs text-muted">
                past dead tokens: {Math.round(d.pct_in_dead * 100)}% had a value at or below this one. survivors:{" "}
                {Math.round(d.pct_in_survivors * 100)}% did.
              </span>
            </li>
          ))}
        </ul>
      ) : drivers.kind === "cell" ? (
        <div className="mt-4 rounded-md border-2 border-dashed border-border p-4 text-sm">
          <p>
            Base-rate cell used: <span className="font-mono">{drivers.cell}</span>
          </p>
          <p className="mt-2 text-muted">{drivers.note}</p>
        </div>
      ) : (
        <p className="mt-4 rounded-md border-2 border-dashed border-border p-4 text-sm">{drivers.note}</p>
      )}
    </Card>
  );
}
