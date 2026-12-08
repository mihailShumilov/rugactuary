/** Number and address formatting rules from BUILD_SPEC §11.2. Pure, locale-fixed. */

const usdInt = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

/** `$1,234` below 10k, `$12.3k` / `$1.2M` above. */
export function formatUsd(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const sign = value < 0 ? "−" : "";
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `${sign}$${trim1(abs / 1_000_000)}M`;
  if (abs >= 10_000) return `${sign}$${trim1(abs / 1_000)}k`;
  return `${sign}$${usdInt.format(Math.round(abs))}`;
}

/** Hero probability: integer percent, clamped to [0, 100]. */
export function formatPctInt(p: number): string {
  if (!Number.isFinite(p)) return "—";
  return `${Math.round(Math.min(1, Math.max(0, p)) * 100)}%`;
}

/** Above this a death probability is shown as "≥ 98%" (and below 1 − this as "≤ 2%"). */
export const P_DEATH_DISPLAY_EDGE = 0.98;

/**
 * A death probability for display. Near 0 or 1 the committed value (clipped to [0.001, 0.999]) is more precise than the
 * evidence behind it (e.g. M1's top isotonic block: 0 survivors in 184 calibration rows supports about ≥ 98%), so the
 * edges are shown as bounds. The committed number itself is unchanged (API, receipts).
 */
export function formatPDeath(p: number): string {
  if (!Number.isFinite(p)) return "—";
  if (p >= P_DEATH_DISPLAY_EDGE) return `≥${Math.round(P_DEATH_DISPLAY_EDGE * 100)}%`;
  if (p <= 1 - P_DEATH_DISPLAY_EDGE) return `≤${Math.round((1 - P_DEATH_DISPLAY_EDGE) * 100)}%`;
  return formatPctInt(p);
}

/** Tables: one decimal. */
export function formatPct1(p: number): string {
  if (!Number.isFinite(p)) return "—";
  return `${(p * 100).toFixed(1)}%`;
}

/** Pool fees: up to 2 decimals, trailing zeros dropped (`0.25%`, `0.3%`, `1%`); formatPct1 would round 0.25% up. */
export function formatFeePct(fee: number): string {
  if (!Number.isFinite(fee)) return "—";
  return `${(Math.round(fee * 10_000) / 100).toFixed(2).replace(/\.?0+$/, "")}%`;
}

/** `Ab12…xY9z` */
export function shortAddress(address: string, head = 4, tail = 4): string {
  if (address.length <= head + tail + 1) return address;
  return `${address.slice(0, head)}…${address.slice(-tail)}`;
}

function trim1(x: number): string {
  return (Math.round(x * 10) / 10).toFixed(1).replace(/\.0$/, "");
}

/** Hours for tables: whole when whole, else one decimal (11.211388888888889 -> 11.2). */
export function formatHours(h: number): string {
  if (!Number.isFinite(h)) return "—";
  const r = Math.round(h * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

/**
 * formatPDeath for renderers whose fonts lack ≥ / ≤ (the OG card): "≥98%" → "98%+", "≤2%" → "0–2%" (same ranges).
 */
export function formatPDeathCard(p: number): string {
  const s = formatPDeath(p);
  if (s.startsWith("≥")) return `${s.slice(1)}+`;
  if (s.startsWith("≤")) return `0–${s.slice(1)}`;
  return s;
}
