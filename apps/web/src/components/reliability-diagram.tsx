import {
  constantRateBrier,
  distinctStated,
  formatPct1,
  groupByStated,
  MIN_DISTINCT_FOR_DIAGRAM,
} from "@rug-actuary/core";
import { useId } from "react";

export type Bin = { n: number; mean_p: number; mean_y: number; lo: number | null; hi: number | null };

// Text is 13 viewBox units: ≥ 12 px on screen down to a 300 px wide figure (13 × 300 / 320).
const W = 320;
const PLOT = 228;
const PAD = { left: 64, top: 12 };
const HIST = 44;
const H = PAD.top + PLOT + 44 + HIST + 22;
const TICKS = [0, 0.25, 0.5, 0.75, 1];

const x = (p: number) => PAD.left + p * PLOT;
const y = (p: number) => PAD.top + PLOT - p * PLOT;

/**
 * One-sentence takeaway above the chart, computed from the bins (design system: charts lead with their takeaway).
 * `ece` = Σ (n_b / n) · |mean p_b − mean y_b|, in probability units.
 */
export function reliabilityTakeaway(all: readonly Bin[], ece: number): string {
  // Few distinct stated values: count per stated value, not per stacked bin.
  const few = distinctStated(all) < MIN_DISTINCT_FOR_DIAGRAM;
  const bins = few ? groupByStated(all).map((r) => ({ ...r, mean_p: r.p, mean_y: r.rate })) : all;
  const unit = few ? "stated values" : "bins";
  const above = bins.filter((b) => b.mean_p > b.mean_y).length;
  const below = bins.filter((b) => b.mean_p < b.mean_y).length;
  const lean =
    above > below
      ? `the stated probability was above the observed death rate in ${above} of ${bins.length} ${unit}`
      : below > above
        ? `the stated probability was below the observed death rate in ${below} of ${bins.length} ${unit}`
        : `it was above the observed rate in as many ${unit} as it was below`;
  return `On average the stated probability was ${(ece * 100).toFixed(1)} percentage points from the observed death rate; ${lean}.`;
}

/**
 * Reliability diagram (BUILD_SPEC §11.2): diagonal reference, equal-mass bins with 95% CI whiskers and a
 * count histogram below. Single series, so no legend; each point has a hover title and the bins are also
 * given as a table for screen readers.
 */
export function ReliabilityDiagram({ bins, caption }: { bins: readonly Bin[]; caption: string }) {
  const titleId = useId();
  const maxN = Math.max(1, ...bins.map((b) => b.n));
  const rows = bins.map((b, i) => ({ ...b, key: `bin-${i + 1}` }));
  const histTop = PAD.top + PLOT + 44;
  return (
    <figure className="w-full max-w-[420px]">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-labelledby={titleId} className="h-auto w-full">
        <title id={titleId}>{caption}</title>
        {TICKS.map((t) => (
          <g key={t}>
            <line x1={x(0)} x2={x(1)} y1={y(t)} y2={y(t)} className="stroke-border" strokeWidth={1} />
            <text x={PAD.left - 6} y={y(t) + 4} textAnchor="end" className="fill-muted font-mono text-[13px]">
              {Math.round(t * 100)}%
            </text>
            <text x={x(t)} y={PAD.top + PLOT + 16} textAnchor="middle" className="fill-muted font-mono text-[13px]">
              {Math.round(t * 100)}%
            </text>
          </g>
        ))}
        <line x1={x(0)} y1={y(0)} x2={x(1)} y2={y(1)} className="stroke-muted" strokeWidth={1} strokeDasharray="4 4" />
        <text x={x(0.98)} y={y(0.98) + 16} textAnchor="end" className="fill-muted text-[13px]">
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
        <text x={x(0.5)} y={PAD.top + PLOT + 34} textAnchor="middle" className="fill-muted text-[13px]">
          Predicted death probability (%)
        </text>
        <text transform={`translate(13 ${y(0.5)}) rotate(-90)`} textAnchor="middle" className="fill-muted text-[13px]">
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
        <text x={x(0.5)} y={histTop + HIST + 18} textAnchor="middle" className="fill-muted text-[13px]">
          Rows per bin
        </text>
      </svg>
      <figcaption>
        <details className="mt-2 text-xs">
          <summary className="cursor-pointer text-muted hover:text-text">Show the bins as a table</summary>
          <div className="relative mt-2 overflow-x-auto">
            <table className="w-full text-left font-mono">
              <caption className="sr-only">{caption}</caption>
              <thead className="text-muted">
                <tr>
                  <th scope="col" className="px-2 py-1 font-normal">
                    Predicted
                  </th>
                  <th scope="col" className="px-2 py-1 font-normal">
                    Observed
                  </th>
                  <th scope="col" className="px-2 py-1 font-normal">
                    95% CI
                  </th>
                  <th scope="col" className="px-2 py-1 text-right font-normal">
                    Rows
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((b) => (
                  <tr key={`t-${b.key}`} className="border-t">
                    <td className="px-2 py-1">{formatPct1(b.mean_p)}</td>
                    <td className="px-2 py-1">{formatPct1(b.mean_y)}</td>
                    <td className="px-2 py-1">
                      {b.lo !== null && b.hi !== null ? `${formatPct1(b.lo)} to ${formatPct1(b.hi)}` : "—"}
                    </td>
                    <td className="px-2 py-1 text-right">{b.n}</td>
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

/**
 * Few-valued forecasts (rates models state only a handful of distinct p): equal-mass bins would stack at one x and the
 * diagonal label would collide, so show one row per stated p with a Wilson 95% interval, and the Brier of a constant
 * forecast at the pooled observed rate as the reference.
 */
export function ReliabilityTable({ bins, caption }: { bins: readonly Bin[]; caption: string }) {
  const rows = groupByStated(bins);
  const ref = constantRateBrier(bins);
  return (
    <figure className="w-full max-w-[520px]">
      <div className="overflow-x-auto">
        <table className="w-full text-left font-mono text-xs" data-testid="reliability-table">
          <caption className="sr-only">{caption}</caption>
          <thead className="text-muted">
            <tr>
              <th scope="col" className="px-2 py-1 font-normal">
                Stated p
              </th>
              <th scope="col" className="px-2 py-1 text-right font-normal">
                Rows (n)
              </th>
              <th scope="col" className="px-2 py-1 text-right font-normal">
                Observed death rate
              </th>
              <th scope="col" className="px-2 py-1 font-normal">
                Wilson 95% interval
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.p} className="border-t">
                <th scope="row" className="px-2 py-1 font-normal">
                  {formatPct1(r.p)}
                </th>
                <td className="px-2 py-1 text-right">{r.n}</td>
                <td className="px-2 py-1 text-right">{formatPct1(r.rate)}</td>
                <td className="px-2 py-1">
                  {formatPct1(r.lo)} to {formatPct1(r.hi)}
                </td>
              </tr>
            ))}
            {ref ? (
              <tr className="border-t-2 text-muted">
                <th scope="row" className="px-2 py-1 font-normal">
                  reference
                </th>
                <td className="px-2 py-1 text-right">{ref.n}</td>
                <td className="px-2 py-1 text-right">{formatPct1(ref.rate)}</td>
                <td className="px-2 py-1">a constant at the observed rate scores Brier {ref.brier.toFixed(3)}</td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
      <figcaption className="mt-2 text-xs text-muted">
        Fewer than {MIN_DISTINCT_FOR_DIAGRAM} distinct stated probabilities, so a binned diagram would stack at one
        point. Rug Actuary estimates, descriptive only.
      </figcaption>
    </figure>
  );
}

/** Diagram when there are enough distinct stated probabilities to spread over the axis, otherwise the table. */
export function Reliability({ bins, caption }: { bins: readonly Bin[]; caption: string }) {
  return distinctStated(bins) < MIN_DISTINCT_FOR_DIAGRAM ? (
    <ReliabilityTable bins={bins} caption={caption} />
  ) : (
    <ReliabilityDiagram bins={bins} caption={caption} />
  );
}
