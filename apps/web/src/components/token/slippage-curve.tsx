import { ESTIMATE_LABEL, formatPct1, formatUsd } from "@rug-actuary/core";
import type { OkReport } from "@/lib/token-api";
import { Card, CardTitle, Takeaway } from "./ui";

const W = 640;
const H = 280;
const M = { l: 56, r: 16, t: 16, b: 48 };

/** Slippage by trade size: area, log x, % lost on y, marker at S*. Custom SVG, no chart library. */
export default function SlippageCurve({ report }: { report: OkReport }) {
  const pts = report.slippage.points;
  const first = pts[0];
  const last = pts.at(-1);
  if (!first || !last) return null;
  const xMin = Math.log10(first.size_usd);
  const xMax = Math.log10(last.size_usd);
  const yMax = Math.max(0.05, ...pts.map((p) => p.sell_at_death)) * 1.1;
  const x = (usd: number) => M.l + ((Math.log10(usd) - xMin) / (xMax - xMin)) * (W - M.l - M.r);
  const y = (f: number) => H - M.b - (f / yMax) * (H - M.t - M.b);
  const line = (k: "buy" | "sell" | "sell_at_death") =>
    pts.map((p, i) => `${i === 0 ? "M" : "L"}${x(p.size_usd).toFixed(1)},${y(p[k]).toFixed(1)}`).join(" ");
  const area = `${line("sell_at_death")} L${x(last.size_usd)},${y(0)} L${x(first.size_usd)},${y(0)} Z`;
  const sStar = report.sizing.available ? report.sizing.s_star : null;
  const markerOk = sStar !== null && sStar >= first.size_usd && sStar <= last.size_usd;
  const yTicks = [0, yMax / 2, yMax].map((v) => Math.round(v * 100) / 100);
  const death = pts.find((p) => p.size_usd === 1000) ?? last;

  return (
    <Card aria-labelledby="slip-title">
      <CardTitle id="slip-title">what it costs to get in and out</CardTitle>
      <Takeaway>
        A {formatUsd(death.size_usd)} trade loses about {formatPct1(death.buy)} to enter and{" "}
        {formatPct1(death.sell_at_death)} to exit once the pool has collapsed to 15% of its reserve.
      </Takeaway>
      <figure className="mt-4">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-describedby="slip-desc" className="h-auto w-full">
          <title>Slippage by trade size</title>
          <desc id="slip-desc">
            Slippage by trade size, log scale, for entry, exit while alive and exit at the collapse threshold. Values
            are in the table below.
          </desc>
          {yTicks.map((t) => (
            <g key={t}>
              <line x1={M.l} x2={W - M.r} y1={y(t)} y2={y(t)} className="stroke-border/30" />
              <text x={M.l - 8} y={y(t) + 4} textAnchor="end" className="fill-muted font-mono text-[11px]">
                {formatPct1(t)}
              </text>
            </g>
          ))}
          {pts.map((p) => (
            <text
              key={p.size_usd}
              x={x(p.size_usd)}
              y={H - M.b + 16}
              textAnchor="middle"
              className="fill-muted font-mono text-[11px]"
            >
              {formatUsd(p.size_usd)}
            </text>
          ))}
          <text x={(M.l + W - M.r) / 2} y={H - 6} textAnchor="middle" className="fill-text text-[12px]">
            trade size (usd, log scale)
          </text>
          <text
            transform={`translate(12 ${(M.t + H - M.b) / 2}) rotate(-90)`}
            textAnchor="middle"
            className="fill-text text-[12px]"
          >
            lost to slippage and fee (%)
          </text>
          <path d={area} className="fill-holo-2/40" />
          <path d={line("sell_at_death")} fill="none" strokeWidth={2} className="stroke-risk-high" />
          <path d={line("sell")} fill="none" strokeWidth={2} className="stroke-text" strokeDasharray="6 4" />
          <path d={line("buy")} fill="none" strokeWidth={2} className="stroke-risk-low" />
          <text
            x={x(last.size_usd) - 4}
            y={y(last.sell_at_death) - 6}
            textAnchor="end"
            className="fill-risk-high text-[11px] font-bold"
          >
            exit after collapse
          </text>
          <text
            x={x(last.size_usd) - 4}
            y={y(last.buy) - 6}
            textAnchor="end"
            className="fill-risk-low text-[11px] font-bold"
          >
            entry
          </text>
          <text
            x={x(last.size_usd) - 4}
            y={y(last.sell) + 14}
            textAnchor="end"
            className="fill-text text-[11px] font-bold"
          >
            exit, still alive
          </text>
          {markerOk ? (
            <g>
              <line
                x1={x(sStar)}
                x2={x(sStar)}
                y1={M.t}
                y2={H - M.b}
                strokeWidth={2}
                strokeDasharray="3 3"
                className="stroke-text"
              />
              <text x={x(sStar) + 6} y={M.t + 12} className="fill-text font-mono text-[11px] font-bold">
                max size {formatUsd(sStar)}
              </text>
            </g>
          ) : null}
        </svg>
        <figcaption className="mt-2 text-xs text-muted">
          {ESTIMATE_LABEL}: constant-product, reserve {formatUsd(report.slippage.reserve_t0)} split half and half, fee{" "}
          {formatPct1(report.slippage.fee)}
          {report.slippage.fee_assumed ? " (assumed for this DEX)" : ""}. Not a quote.
        </figcaption>
        <table className="sr-only">
          <caption>Slippage by trade size</caption>
          <thead>
            <tr>
              <th scope="col">Size</th>
              <th scope="col">Entry</th>
              <th scope="col">Exit alive</th>
              <th scope="col">Exit after collapse</th>
            </tr>
          </thead>
          <tbody>
            {pts.map((p) => (
              <tr key={p.size_usd}>
                <th scope="row">{formatUsd(p.size_usd)}</th>
                <td>{formatPct1(p.buy)}</td>
                <td>{formatPct1(p.sell)}</td>
                <td>{formatPct1(p.sell_at_death)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </figure>
    </Card>
  );
}
