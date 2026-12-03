import { formatPct1 } from "@rug-actuary/core";
import { useId } from "react";

export type Bin = { n: number; mean_p: number; mean_y: number; lo: number | null; hi: number | null };

const W = 320;
const PLOT = 240;
const PAD = { left: 52, top: 12 };
const HIST = 44;
const H = PAD.top + PLOT + 40 + HIST + 8;
const TICKS = [0, 0.25, 0.5, 0.75, 1];

const x = (p: number) => PAD.left + p * PLOT;
const y = (p: number) => PAD.top + PLOT - p * PLOT;

/**
 * Reliability diagram (BUILD_SPEC §11.2): diagonal reference, equal-mass bins with 95% CI whiskers and a
 * count histogram below. Single series, so no legend; each point has a hover title and the bins are also
 * given as a table for screen readers.
 */
export function ReliabilityDiagram({ bins, caption }: { bins: readonly Bin[]; caption: string }) {
  const titleId = useId();
  const maxN = Math.max(1, ...bins.map((b) => b.n));
  const rows = bins.map((b, i) => ({ ...b, key: `bin-${i + 1}` }));
  const histTop = PAD.top + PLOT + 40;
  return (
    <figure className="w-full max-w-[420px]">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-labelledby={titleId} className="h-auto w-full">
        <title id={titleId}>{caption}</title>
        {TICKS.map((t) => (
          <g key={t}>
            <line x1={x(0)} x2={x(1)} y1={y(t)} y2={y(t)} className="stroke-border" strokeWidth={1} />
            <text x={PAD.left - 6} y={y(t) + 4} textAnchor="end" className="fill-muted font-mono text-[10px]">
              {Math.round(t * 100)}%
            </text>
            <text x={x(t)} y={PAD.top + PLOT + 14} textAnchor="middle" className="fill-muted font-mono text-[10px]">
              {Math.round(t * 100)}%
            </text>
          </g>
        ))}
        <line x1={x(0)} y1={y(0)} x2={x(1)} y2={y(1)} className="stroke-muted" strokeWidth={1} strokeDasharray="4 4" />
        <text x={x(0.98)} y={y(0.98) + 14} textAnchor="end" className="fill-muted text-[10px]">
          perfect calibration
        </text>
        {rows.map((b) => (
          <g key={`${b.key}`}>
            <title>{`Predicted ${formatPct1(b.mean_p)}, observed ${formatPct1(b.mean_y)}${
              b.lo !== null && b.hi !== null ? ` (95% CI ${formatPct1(b.lo)} to ${formatPct1(b.hi)})` : ""
            }, n = ${b.n}`}</title>
            {b.lo !== null && b.hi !== null && (
              <line
                x1={x(b.mean_p)}
                x2={x(b.mean_p)}
                y1={y(b.lo)}
                y2={y(b.hi)}
                className="stroke-text"
                strokeWidth={2}
                strokeLinecap="round"
                opacity={0.45}
              />
            )}
            <circle cx={x(b.mean_p)} cy={y(b.mean_y)} r={4} className="fill-text stroke-surface" strokeWidth={2} />
            <circle cx={x(b.mean_p)} cy={y(b.mean_y)} r={12} fill="transparent" />
          </g>
        ))}
        <text x={x(0.5)} y={PAD.top + PLOT + 30} textAnchor="middle" className="fill-muted text-[11px]">
          Predicted probability of death (%)
        </text>
        <text transform={`translate(12 ${y(0.5)}) rotate(-90)`} textAnchor="middle" className="fill-muted text-[11px]">
          Observed death rate (%)
        </text>
        {rows.map((b) => {
          const h = (b.n / maxN) * HIST;
          return (
            <rect
              key={`h-${b.key}`}
              x={x(b.mean_p) - 3}
              y={histTop + HIST - h}
              width={6}
              height={h}
              rx={2}
              className="fill-muted"
              opacity={0.6}
            />
          );
        })}
        <text x={PAD.left - 6} y={histTop + HIST} textAnchor="end" className="fill-muted text-[10px]">
          n
        </text>
      </svg>
      <figcaption>
        <details className="mt-2 text-xs">
          <summary className="cursor-pointer text-muted hover:text-text">Show the bins as a table</summary>
          <div className="relative mt-2 overflow-x-auto">
            <table className="w-full text-left font-mono">
              <caption className="sr-only">{caption}</caption>
              <thead>
                <tr>
                  <th scope="col">Predicted</th>
                  <th scope="col">Observed</th>
                  <th scope="col">95% CI</th>
                  <th scope="col">Rows</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((b) => (
                  <tr key={`t-${b.key}`}>
                    <td>{formatPct1(b.mean_p)}</td>
                    <td>{formatPct1(b.mean_y)}</td>
                    <td>{b.lo !== null && b.hi !== null ? `${formatPct1(b.lo)} to ${formatPct1(b.hi)}` : "—"}</td>
                    <td>{b.n}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      </figcaption>
    </figure>
  );
}
