/** Calibration helpers for few-valued forecasts (rates models). Pure. */

/** Fewer distinct stated probabilities than this: a binned diagram stacks at one x, so a table is shown instead. */
export const MIN_DISTINCT_FOR_DIAGRAM = 5;

/** Wilson score interval for k events in n trials (default 95%). [0, 1] for n = 0 is not defined: returns null. */
export function wilsonInterval(k: number, n: number, z = 1.959964): { lo: number; hi: number } | null {
  if (!Number.isFinite(k) || !Number.isFinite(n) || n <= 0 || k < 0 || k > n) return null;
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return { lo: Math.max(0, centre - half), hi: Math.min(1, centre + half) };
}

export type StatedBin = { n: number; mean_p: number; mean_y: number };
export type StatedRow = { p: number; n: number; deaths: number; rate: number; lo: number; hi: number };

/** Stated probabilities are equal when they agree to this many decimals (the forecasts are rounded to 6 dp). */
const SAME_P = 1e-4;

/** Number of distinct stated probabilities among the bins. */
export function distinctStated(bins: readonly StatedBin[]): number {
  return groupByStated(bins).length;
}

/**
 * Merge bins that carry the same stated probability: n adds up, deaths = Σ n·mean_y (rounded per bin), rate = deaths/n,
 * with a Wilson 95% interval. Sorted by p.
 */
export function groupByStated(bins: readonly StatedBin[]): StatedRow[] {
  const groups: { p: number; pn: number; n: number; deaths: number }[] = [];
  for (const b of [...bins].sort((a, c) => a.mean_p - c.mean_p)) {
    if (b.n <= 0) continue;
    const g = groups.find((x) => Math.abs(x.p - b.mean_p) < SAME_P);
    const deaths = Math.round(b.n * b.mean_y);
    if (g) {
      g.pn += b.mean_p * b.n;
      g.n += b.n;
      g.deaths += deaths;
    } else groups.push({ p: b.mean_p, pn: b.mean_p * b.n, n: b.n, deaths });
  }
  return groups.map((g) => {
    const ci = wilsonInterval(g.deaths, g.n) ?? { lo: 0, hi: 1 };
    return { p: g.pn / g.n, n: g.n, deaths: g.deaths, rate: g.deaths / g.n, lo: ci.lo, hi: ci.hi };
  });
}

/** Brier score of a constant forecast equal to the observed death rate r: r(1 − r). null without rows. */
export function constantRateBrier(bins: readonly StatedBin[]): { brier: number; rate: number; n: number } | null {
  const g = groupByStated(bins.map((b) => ({ ...b, mean_p: 0 })));
  const all = g[0];
  if (!all) return null;
  return { brier: all.rate * (1 - all.rate), rate: all.rate, n: all.n };
}

/** The band [p − LEVEL_BAND, p + LEVEL_BAND] clipped to [0, 1], rounded to 6 dp (token page level record). */
/**
 * How a stated probability compares with what its level has done so far (interim, descriptive): the observed rate and
 * whether the stated p lies below (`too_low`: risk understated) or above (`too_high`) the Wilson interval.
 */
export function levelVerdict(
  r: { n: number; dead: number; ci_lo: number; ci_hi: number },
  p: number,
): { rate: number; verdict: "too_low" | "too_high" | "consistent" } {
  const rate = r.n > 0 ? r.dead / r.n : 0;
  const verdict = p < r.ci_lo ? "too_low" : p > r.ci_hi ? "too_high" : "consistent";
  return { rate, verdict };
}

export function levelBand(p: number, band = 0.025): { lo: number; hi: number } {
  const r = (x: number) => Math.round(Math.min(1, Math.max(0, x)) * 1e6) / 1e6;
  return { lo: r(p - band), hi: r(p + band) };
}
