import { formatPctInt, MIN_COHORT_N, SURVIVAL_CAPTION } from "@rug-actuary/core";
import type { OkReport } from "@/lib/token-api";
import { Card, CardTitle, Takeaway } from "./ui";

const W = 640;
const H = 260;
const M = { l: 52, r: 16, t: 16, b: 48 };
const T_MAX = 168;

/** "lookalike graveyard": Kaplan-Meier step curve of the token's cohort with a 95% band. Custom SVG. */
export default function SurvivalCurve({ cohort }: { cohort: OkReport["cohort"] }) {
  const c = cohort.curve;
  const label = cohort.key?.replaceAll("|", " · ") ?? "no cohort (reserve below $25k)";
  const x = (t: number) => M.l + (t / T_MAX) * (W - M.l - M.r);
  const y = (s: number) => H - M.b - s * (H - M.t - M.b);

  if (!c?.shown) {
    return (
      <Card aria-labelledby="surv-title">
        <CardTitle id="surv-title">lookalike graveyard</CardTitle>
        <p className="mt-3 rounded-md border-2 border-dashed border-border p-4 text-sm">
          Not enough lookalikes yet
          {c ? ` (${c.n} resolved, ${c.events} dead; we show a curve from ${MIN_COHORT_N})` : ""}. Cohort:{" "}
          <span className="font-mono">{label}</span>.
        </p>
      </Card>
    );
  }
  const steps = c.steps;
  const path = (k: "survival" | "lower" | "upper") => {
    let d = `M${x(0)},${y(1)}`;
    let prev = 1;
    for (const s of steps) {
      d += ` L${x(s.t_h)},${y(prev)} L${x(s.t_h)},${y(s[k])}`;
      prev = s[k];
    }
    return `${d} L${x(T_MAX)},${y(prev)}`;
  };
  const band = (() => {
    let up = `M${x(0)},${y(1)}`;
    let lo = "";
    let pu = 1;
    let pl = 1;
    const lows: string[] = [`L${x(0)},${y(1)}`];
    for (const s of steps) {
      up += ` L${x(s.t_h)},${y(pu)} L${x(s.t_h)},${y(s.upper)}`;
      lows.push(`L${x(s.t_h)},${y(pl)} L${x(s.t_h)},${y(s.lower)}`);
      pu = s.upper;
      pl = s.lower;
    }
    up += ` L${x(T_MAX)},${y(pu)}`;
    lows.push(`L${x(T_MAX)},${y(pl)}`);
    lo = lows.reverse().join(" ");
    return `${up} ${lo} Z`;
  })();
  const end = steps.at(-1)?.survival ?? 1;
  const ticks = [0, 24, 72, 168];

  return (
    <Card aria-labelledby="surv-title">
      <CardTitle id="surv-title">lookalike graveyard</CardTitle>
      <Takeaway>
        Of {c.n} resolved lookalikes ({label}), {c.events} were dead; about {formatPctInt(end)} were still alive by day
        7.
      </Takeaway>
      <figure className="mt-4">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-describedby="surv-desc" className="h-auto w-full">
          <title>Share of lookalike tokens still alive over time</title>
          <desc id="surv-desc">
            Share of lookalike tokens still alive by hours since the forecast, as a step curve with a 95 percent band.
            Steps are listed in the table below.
          </desc>
          {[0, 0.5, 1].map((t) => (
            <g key={t}>
              <line x1={M.l} x2={W - M.r} y1={y(t)} y2={y(t)} className="stroke-border/30" />
              <text x={M.l - 8} y={y(t) + 4} textAnchor="end" className="fill-muted font-mono text-[11px]">
                {formatPctInt(t)}
              </text>
            </g>
          ))}
          {ticks.map((t) => (
            <text key={t} x={x(t)} y={H - M.b + 16} textAnchor="middle" className="fill-muted font-mono text-[11px]">
              {t === 168 ? "7 d" : `${t} h`}
            </text>
          ))}
          <text x={(M.l + W - M.r) / 2} y={H - 6} textAnchor="middle" className="fill-text text-[12px]">
            hours since the forecast was committed
          </text>
          <text
            transform={`translate(12 ${(M.t + H - M.b) / 2}) rotate(-90)`}
            textAnchor="middle"
            className="fill-text text-[12px]"
          >
            still alive (%)
          </text>
          <path d={band} className="fill-holo-1/50" />
          <path d={path("survival")} fill="none" strokeWidth={2} className="stroke-text" />
          <text x={x(T_MAX) - 4} y={y(end) - 8} textAnchor="end" className="fill-text text-[11px] font-bold">
            alive: {formatPctInt(end)}
          </text>
        </svg>
        <figcaption className="mt-2 text-xs text-muted">
          n = {c.n}, events = {c.events}. {SURVIVAL_CAPTION}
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
                <th scope="row">{s.t_h}</th>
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
