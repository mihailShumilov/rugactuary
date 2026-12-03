import { ESTIMATE_LABEL, formatFeePct, formatPct1, formatUsd } from "@rug-actuary/core";
import type { OkReport } from "@/lib/token-api";
import { Card, CardTitle, Takeaway } from "./ui";
import { thinTicks, useWidth } from "./use-width";

const H = 300;
const M = { l: 60, r: 16, t: 20, b: 56 };

/**
 * Slippage by trade size: area, log x, % lost on y, marker at S*. Custom SVG drawn at 1 unit = 1 px so text stays
 * 12 px. Entering and exiting a live pool cost the same in a constant-product pool, so they are one line.
 */
export default function SlippageCurve({ report }: { report: OkReport }) {
  const [boxRef, W] = useWidth<HTMLDivElement>();
  const pts = report.slippage.points;
  const first = pts[0];
  const last = pts.at(-1);
  if (!first || !last) return null;
  const xMin = Math.log10(first.size_usd);
  const xMax = Math.log10(last.size_usd);
  const yMax = Math.max(0.05, ...pts.map((p) => p.sell_at_death)) * 1.1;
  const x = (usd: number) => M.l + ((Math.log10(usd) - xMin) / (xMax - xMin)) * (W - M.l - M.r);
  const y = (f: number) => H - M.b - (f / yMax) * (H - M.t - M.b);
  const line = (k: "buy" | "sell_at_death") =>
    pts.map((p, i) => `${i === 0 ? "M" : "L"}${x(p.size_usd).toFixed(1)},${y(p[k]).toFixed(1)}`).join(" ");
  const area = `${line("sell_at_death")} L${x(last.size_usd)},${y(0)} L${x(first.size_usd)},${y(0)} Z`;
  const sStar = report.sizing.available ? report.sizing.s_star : null;
  const markerOk = sStar !== null && sStar >= first.size_usd && sStar <= last.size_usd;
  const yTicks = [0, yMax / 2, yMax].map((v) => Math.round(v * 100) / 100);
  const xTicks = thinTicks(pts.length, Math.floor((W - M.l - M.r) / 64));
  const death = pts.find((p) => p.size_usd === 1000) ?? last;
  const flip = markerOk && x(sStar) > W / 2;

  return (
    <Card shadow="cyan" aria-labelledby="slip-title">
      <CardTitle id="slip-title">what it costs to get in and out</CardTitle>
      <Takeaway>
        A {formatUsd(death.size_usd)} trade loses about {formatPct1(death.buy)} to get in or out while the pool is
        alive, and {formatPct1(death.sell_at_death)} to get out once it has collapsed to 15% of its reserve.
      </Takeaway>
      <figure className="mt-4">
        <div ref={boxRef}>
          <svg
            width={W}
            height={H}
            viewBox={`0 0 ${W} ${H}`}
            role="img"
            aria-describedby="slip-desc"
            className="block max-w-full"
          >
            <title>Slippage by trade size</title>
            <desc id="slip-desc">
              Slippage by trade size, log scale, for getting in or out of a live pool and for getting out after the pool
              has collapsed to 15% of its reserve. Values are in the table below.
            </desc>
            {yTicks.map((t) => (
              <g key={t}>
                <line x1={M.l} x2={W - M.r} y1={y(t)} y2={y(t)} className="stroke-border/30" />
                <text x={M.l - 8} y={y(t) + 4} textAnchor="end" className="fill-muted font-mono text-xs">
                  {formatPct1(t)}
                </text>
              </g>
            ))}
            {xTicks.map((i) => {
              const p = pts[i];
              return p ? (
                <text
                  key={p.size_usd}
                  x={x(p.size_usd)}
                  y={H - M.b + 18}
                  textAnchor="middle"
                  className="fill-muted font-mono text-xs"
                >
                  {formatUsd(p.size_usd)}
                </text>
              ) : null;
            })}
            <text x={(M.l + W - M.r) / 2} y={H - 8} textAnchor="middle" className="fill-text text-xs font-bold">
              trade size (usd, log scale)
            </text>
            <text
              transform={`translate(14 ${(M.t + H - M.b) / 2}) rotate(-90)`}
              textAnchor="middle"
              className="fill-text text-xs font-bold"
            >
              lost (%)
            </text>
            <path d={area} className="fill-holo-2/40" />
            <path
              d={line("sell_at_death")}
              fill="none"
              strokeWidth={3}
              strokeLinejoin="round"
              className="stroke-risk-high"
            />
            <path d={line("buy")} fill="none" strokeWidth={3} strokeLinejoin="round" className="stroke-risk-low" />
            <text
              x={x(last.size_usd) - 12}
              y={y(last.sell_at_death) + 5}
              textAnchor="end"
              className="fill-risk-high text-xs font-bold"
            >
              exit after collapse
            </text>
            <text
              x={x(last.size_usd) - 12}
              y={y(last.buy) - 14}
              textAnchor="end"
              paintOrder="stroke"
              strokeWidth={4}
              className="fill-risk-low stroke-surface text-xs font-bold"
            >
              in or out, pool alive
            </text>
            {markerOk ? (
              <g>
                <line
                  x1={x(sStar)}
                  x2={x(sStar)}
                  y1={M.t}
                  y2={H - M.b}
                  strokeWidth={3}
                  strokeDasharray="4 4"
                  className="stroke-text"
                />
                <text
                  x={x(sStar) + (flip ? -6 : 6)}
                  y={M.t + 12}
                  textAnchor={flip ? "end" : "start"}
                  className="fill-text font-mono text-xs font-bold"
                >
                  max size {formatUsd(sStar)}
                </text>
              </g>
            ) : null}
          </svg>
        </div>
        <figcaption className="mt-2 text-xs text-muted">
          {ESTIMATE_LABEL}: constant-product, reserve {formatUsd(report.slippage.reserve_t0)} split half and half, fee{" "}
          {formatFeePct(report.slippage.fee)}
          {report.slippage.fee_assumed ? " (assumed for this DEX)" : ""}. Not a quote.
        </figcaption>
        <table className="sr-only">
          <caption>Slippage by trade size</caption>
          <thead>
            <tr>
              <th scope="col">Size</th>
              <th scope="col">In or out, pool alive</th>
              <th scope="col">Out after collapse</th>
            </tr>
          </thead>
          <tbody>
            {pts.map((p) => (
              <tr key={p.size_usd}>
                <th scope="row">{formatUsd(p.size_usd)}</th>
                <td>{formatPct1(p.buy)}</td>
                <td>{formatPct1(p.sell_at_death)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </figure>
    </Card>
  );
}
