import { formatHours, formatPctInt, MIN_COHORT_N, SURVIVAL_CAPTION } from "@rug-actuary/core";
import type { ReactNode } from "react";
import type { OkReport } from "@/lib/token-api";
import { Card, CardTitle, Takeaway } from "./ui";
import { useWidth } from "./use-width";

const H = 320;
const M = { l: 56, r: 16, t: 24, b: 56 };
const T_MAX = 168;
const STONES = [
  { t: 24, label: "24 h" },
  { t: 72, label: "72 h" },
  { t: 168, label: "7 d" },
] as const;

type Step = NonNullable<OkReport["cohort"]["curve"]>["steps"][number];

/** Share alive at `t` hours: the step function is right-continuous. */
function aliveAt(steps: readonly Step[], t: number): number {
  let s = 1;
  for (const st of steps) {
    if (st.t_h > t) break;
    s = st.survival;
  }
  return s;
}

/** "lookalike graveyard": Kaplan-Meier step curve of the token's cohort with a 95% band and a tombstone per head. */
export default function SurvivalCurve({
  cohort,
  title = "lookalike graveyard",
  takeaway,
  caption = SURVIVAL_CAPTION,
  idPrefix = "surv",
}: {
  cohort: OkReport["cohort"];
  /** Card heading; the /cohorts page names the cohort instead. */
  title?: string;
  /** One-sentence takeaway above the chart; defaults to the token page sentence. */
  takeaway?: ReactNode;
  /** Figure caption; `null` when the page already shows it once (the /cohorts page). */
  caption?: string | null;
  /** DOM id prefix, unique per chart on a page. */
  idPrefix?: string;
}) {
  const titleId = `${idPrefix}-title`;
  const descId = `${idPrefix}-desc`;
  const [boxRef, W] = useWidth<HTMLDivElement>();
  const c = cohort.curve;
  const label = cohort.key?.replaceAll("|", " · ") ?? "no cohort (reserve below $25k)";
  const x = (t: number) => M.l + (t / T_MAX) * (W - M.l - M.r);
  const y = (s: number) => H - M.b - s * (H - M.t - M.b);

  if (!c?.shown) {
    return (
      <Card shadow="pink" aria-labelledby={titleId}>
        <CardTitle id={titleId}>{title}</CardTitle>
        <p className="mt-3 rounded-md border-2 border-dashed border-border p-4 text-sm">
          Not enough lookalikes yet
          {c ? ` (${c.n} resolved, ${c.events} dead; we show a curve from ${MIN_COHORT_N})` : ""}. Cohort:{" "}
          <span className="font-mono">{label}</span>.
        </p>
      </Card>
    );
  }
  const steps = c.steps;
  // The curve says nothing beyond the longest follow-up of the cohort: stop the line there and drop later tombstones.
  const tEnd = Math.min(T_MAX, c.follow_up_h);
  const end = aliveAt(steps, tEnd);
  const endLabel = tEnd >= T_MAX ? "day 7" : `hour ${Math.round(tEnd)}`;
  const stones = STONES.filter((s) => s.t <= tEnd);
  const stepPath = (k: "survival" | "lower" | "upper") => {
    let d = `M${x(0)},${y(1)}`;
    let prev = 1;
    for (const s of steps) {
      d += ` L${x(s.t_h)},${y(prev)} L${x(s.t_h)},${y(s[k])}`;
      prev = s[k];
    }
    return `${d} L${x(tEnd)},${y(prev)}`;
  };
  const band = (() => {
    let up = `M${x(0)},${y(1)}`;
    const lows: string[] = [`L${x(0)},${y(1)}`];
    let pu = 1;
    let pl = 1;
    for (const s of steps) {
      up += ` L${x(s.t_h)},${y(pu)} L${x(s.t_h)},${y(s.upper)}`;
      lows.push(`L${x(s.t_h)},${y(pl)} L${x(s.t_h)},${y(s.lower)}`);
      pu = s.upper;
      pl = s.lower;
    }
    up += ` L${x(tEnd)},${y(pu)}`;
    lows.push(`L${x(tEnd)},${y(pl)}`);
    return `${up} ${lows.reverse().join(" ")} Z`;
  })();
  const stoneW = 52;
  const stoneH = 50;
  const stone = (cx: number, cy: number) => {
    const left = cx - stoneW / 2;
    const top = cy - stoneH;
    return `M${left},${cy} V${top + stoneW / 2} A${stoneW / 2},${stoneW / 2} 0 0 1 ${left + stoneW},${top + stoneW / 2} V${cy} Z`;
  };

  return (
    <Card shadow="pink" aria-labelledby={titleId}>
      <CardTitle id={titleId}>{title}</CardTitle>
      <Takeaway>
        {takeaway ?? (
          <>
            Of {c.n} resolved lookalikes ({label}), {c.events} were dead; {formatPctInt(end)} were still alive at{" "}
            {endLabel}.
          </>
        )}
      </Takeaway>
      <figure className="mt-4">
        <div ref={boxRef}>
          <svg
            width={W}
            height={H}
            viewBox={`0 0 ${W} ${H}`}
            role="img"
            aria-describedby={descId}
            className="block max-w-full"
          >
            <title>Share of lookalike tokens still alive over time</title>
            <desc id={descId}>
              Share of lookalike tokens still alive by hours since the forecast, as a step curve with a 95 percent band,
              with a tombstone at each forecast length the cohort was followed to (24 hours, 72 hours, 7 days). Steps
              are listed in the table below.
            </desc>
            {[0, 0.5, 1].map((t) => (
              <g key={t}>
                <line x1={M.l} x2={W - M.r} y1={y(t)} y2={y(t)} className="stroke-border/30" />
                <text x={M.l - 8} y={y(t) + 4} textAnchor="end" className="fill-muted font-mono text-xs">
                  {formatPctInt(t)}
                </text>
              </g>
            ))}
            {STONES.map((s) => (
              <text key={s.t} x={x(s.t)} y={H - M.b + 18} textAnchor="middle" className="fill-muted font-mono text-xs">
                {s.label}
              </text>
            ))}
            <text x={(M.l + W - M.r) / 2} y={H - 8} textAnchor="middle" className="fill-text text-xs font-bold">
              hours since the forecast was committed
            </text>
            <text
              transform={`translate(14 ${(M.t + H - M.b) / 2}) rotate(-90)`}
              textAnchor="middle"
              className="fill-text text-xs font-bold"
            >
              still alive (%)
            </text>
            <path d={band} className="fill-holo-1/50" />
            <path d={stepPath("survival")} fill="none" strokeWidth={3} strokeLinejoin="round" className="stroke-text" />
            {stones.map((s) => {
              const a = aliveAt(steps, s.t);
              const cx = Math.min(Math.max(x(s.t), M.l + stoneW / 2), W - 4 - stoneW / 2);
              const cy = Math.max(y(a), M.t + stoneH);
              return (
                <g key={s.t}>
                  <path d={stone(cx, cy)} strokeWidth={3} className="fill-surface stroke-text" />
                  <text
                    x={cx}
                    y={cy - stoneH / 2 + 2}
                    textAnchor="middle"
                    className="fill-text font-mono text-xs font-bold"
                  >
                    {formatPctInt(a)}
                  </text>
                  <text x={cx} y={cy - 8} textAnchor="middle" className="fill-muted text-xs">
                    {s.label}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
        <figcaption className="mt-2 text-xs text-muted">
          n = {c.n}, events = {c.events}.{caption ? ` ${caption}` : ""}
        </figcaption>
        <table className="sr-only">
          <caption>Survival steps</caption>
          <thead>
            <tr>
              <th scope="col">Hours</th>
              <th scope="col">Alive</th>
              <th scope="col">Low</th>
              <th scope="col">High</th>
              <th scope="col">At risk</th>
            </tr>
          </thead>
          <tbody>
            {steps.map((s) => (
              <tr key={s.t_h}>
                <th scope="row">{formatHours(s.t_h)}</th>
                <td>{formatPctInt(s.survival)}</td>
                <td>{formatPctInt(s.lower)}</td>
                <td>{formatPctInt(s.upper)}</td>
                <td>{s.n_at_risk}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </figure>
    </Card>
  );
}
