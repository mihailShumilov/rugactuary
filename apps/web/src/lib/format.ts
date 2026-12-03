import type { Estimate } from "@rug-actuary/core";

/** Scores (Brier, ECE, AUC, log loss): 3 decimals — never more precision than the sample supports. */
export function fmtScore(x: number | null | undefined): string {
  return x === null || x === undefined || !Number.isFinite(x) ? "—" : x.toFixed(3);
}

/** Signed score for differences: "+0.012" / "−0.004". */
export function fmtDelta(x: number | null | undefined): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return "—";
  const s = Math.abs(x).toFixed(3);
  return x > 0 ? `+${s}` : x < 0 ? `−${s}` : s;
}

/** "0.168 to 0.216" */
export function fmtInterval(ci: { lo: number; hi: number }, f: (x: number) => string = fmtScore): string {
  return `${f(ci.lo)} to ${f(ci.hi)}`;
}

/** A paired difference with its CI; an all-zero difference (identical predictions so far) reads "no difference yet". */
export function fmtDeltaEstimate(e: Estimate | null): string {
  if (e === null || !Number.isFinite(e.value)) return "—";
  if (e.value === 0 && (e.lo ?? 0) === 0 && (e.hi ?? 0) === 0) return "no difference yet (0.000)";
  return fmtEstimate(e, fmtDelta);
}

/** "0.190 (95% CI 0.168–0.216)" */
export function fmtEstimate(e: Estimate | null, f: (x: number) => string = fmtScore): string {
  if (e === null) return "—";
  const ci = e.lo !== null && e.hi !== null ? ` (95% CI ${f(e.lo)} to ${f(e.hi)})` : "";
  return `${f(e.value)}${ci}`;
}

const utc = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "UTC",
  hourCycle: "h23",
});

const utcShort = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "UTC",
  hourCycle: "h23",
});

/** "6 Dec 22:17" (the unit, UTC, goes in the label). */
export function fmtUtcShort(unix: number): string {
  return utcShort.format(new Date(unix * 1000)).replace(",", "");
}

/** "3 Dec 2026, 10:17 UTC" */
export function fmtUtc(unix: number | null | undefined): string {
  return unix === null || unix === undefined ? "—" : `${utc.format(new Date(unix * 1000))} UTC`;
}

/** First 12 hex chars of a hash (the memo form), full value goes in a title attribute. */
export function shortHash(hash: string | null | undefined): string {
  return hash ? `${hash.slice(0, 12)}…` : "—";
}

export const fmtInt = (n: number) => new Intl.NumberFormat("en-US").format(n);
