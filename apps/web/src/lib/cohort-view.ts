import type { CohortCurve } from "@rug-actuary/core";

const QUOTE: Record<string, string> = {
  SOL: "SOL quote",
  USDC: "USDC quote",
  RWA_STOCK: "tokenized-stock quote",
  OTHER: "other quote",
};
const TIER: Record<string, string> = { "100k+": "reserve $100k+", "25-100k": "reserve $25k to $100k" };

/** "pumpswap|SOL|100k+|24" -> readable parts. Unknown parts are shown as they are. */
export function describeCohort(key: string): {
  dex: string;
  quote: string;
  tier: string;
  point: string;
  label: string;
} {
  const [dex = key, quote = "", tier = "", offset = ""] = key.split("|");
  const parts = {
    dex,
    quote: QUOTE[quote] ?? quote,
    tier: TIER[tier] ?? tier,
    point: offset ? `forecast ${offset} h after creation` : "",
  };
  return { ...parts, label: [parts.dex, parts.quote, parts.tier, parts.point].filter(Boolean).join(" · ") };
}

/** Hours as the horizon names used everywhere else: 24 h, 72 h, 7 d. */
export function fmtHours(h: number): string {
  if (h === 168) return "7 d";
  if (h > 0 && h % 24 === 0 && h > 72) return `${h / 24} d`;
  return `${Math.round(h)} h`;
}

export type Median = { kind: "dead_by"; t_h: number } | { kind: "not_reached"; follow_up_h: number };

/**
 * Median time to death read off the Kaplan-Meier steps: the first step where the share alive is 50% or lower. Only
 * steps inside the longest follow-up count (the curve says nothing beyond it); otherwise the curve never crosses.
 */
export function medianOf(c: Pick<CohortCurve, "steps" | "follow_up_h">): Median {
  for (const s of c.steps) {
    if (s.t_h > c.follow_up_h) break;
    if (s.survival <= 0.5) return { kind: "dead_by", t_h: s.t_h };
  }
  return { kind: "not_reached", follow_up_h: c.follow_up_h };
}

export function medianSentence(m: Median): string {
  return m.kind === "dead_by"
    ? `The median token in this cohort is dead by ${fmtHours(m.t_h)}.`
    : `The curve stays above 50% alive through ${fmtHours(m.follow_up_h)}, the longest follow-up, so there is no median death time within this window.`;
}

export function medianShort(m: Median): string {
  return m.kind === "dead_by" ? `dead by ${fmtHours(m.t_h)}` : `not reached within ${fmtHours(m.follow_up_h)}`;
}
