/**
 * Release gates of ADR 012, checked by the engine on its own (the Python `rugml gate` runs first in the pipeline).
 * Reads the model.json only: no validation rows and no scores.
 */
import { z } from "zod";

export const RETRAIN_CUT_RULE = "cal20pct (ADR 012)";
export const MIN_LEVELS = 5;
const CAL_POOL_PERCENT = 20;
const MINIMUMS = { train: 100, train_per_class: 10, calibration: 50, calibration_per_class: 20 } as const;
const LEVEL_CEILING = 0.98;
const P_CLIP = { lo: 0.001, hi: 0.999 } as const; // as core clips every p_death

const GateView = z.looseObject({
  kind: z.string(),
  loss_head: z.number(),
  heads: z.looseObject({
    "24": z.looseObject({
      kind: z.string(),
      calibration: z.looseObject({ kind: z.string(), y: z.array(z.number()) }).optional(),
    }),
    "72": z.looseObject({ kind: z.string() }),
    "168": z.looseObject({ kind: z.string() }),
  }),
  card: z.looseObject({
    data: z.looseObject({ synthetic: z.boolean(), backfill_rows: z.number() }),
    splits: z.looseObject({
      cut_rule: z.looseObject({
        rule: z.string(),
        min_validation_pools: z.number(),
        calibration_pool_percent: z.number(),
        fold_pools: z.looseObject({ train: z.number(), calibration: z.number() }),
        minimums: z.record(z.string(), z.number()),
      }),
    }),
  }),
});

/** Distinct committed values of the 24 h isotonic map below 0.98 (clipped and rounded as records commit them). */
function levelsBelowCeiling(y: readonly number[]): number[] {
  const clipped = y.map((v) => Math.min(P_CLIP.hi, Math.max(P_CLIP.lo, v))).filter((v) => v < LEVEL_CEILING);
  return [...new Set(clipped.map((v) => Math.round(v * 1e6) / 1e6))].sort((a, b) => a - b);
}

/** The failed gates; empty = release allowed. */
export function gateFailures(json: unknown): string[] {
  const p = GateView.safeParse(json);
  if (!p.success) return [`model.json lacks the fields the gates need: ${z.prettifyError(p.error)}`];
  const { kind, loss_head, heads, card } = p.data;
  const rule = card.splits.cut_rule;
  const fails: string[] = [];
  if (kind !== "lightgbm") fails.push(`kind is ${kind}, not lightgbm`);
  if (heads["24"].kind !== "lightgbm") fails.push("24 h head is not trained");
  for (const h of ["72", "168"] as const)
    if (heads[h].kind !== "baseline_a") fails.push(`${h} h head is trained (ADR 012 trains the 24 h head only)`);
  if (card.data.synthetic) fails.push("card.data.synthetic is not false");
  if (card.data.backfill_rows !== 0) fails.push("card reports backfill rows (ADR 007)");
  if (loss_head !== 24) fails.push("loss_head is not 24 (ADR 012)");
  if (rule.rule !== RETRAIN_CUT_RULE) fails.push(`cut rule is not ${RETRAIN_CUT_RULE}`);
  if (rule.min_validation_pools < 100) fails.push("fewer than 100 validation pools required");
  const { train, calibration } = rule.fold_pools;
  if (
    rule.calibration_pool_percent !== CAL_POOL_PERCENT ||
    100 * calibration < CAL_POOL_PERCENT * Math.max(1, train + calibration)
  )
    fails.push(`the calibration fold holds less than ${CAL_POOL_PERCENT}% of the pools`);
  if (Object.entries(MINIMUMS).some(([k, v]) => rule.minimums[k] !== v))
    fails.push("the fold minimums differ from ADR 012");
  const cal = heads["24"].calibration;
  const levels = cal?.kind === "isotonic" ? levelsBelowCeiling(cal.y) : [];
  if (levels.length < MIN_LEVELS)
    fails.push(`24 h isotonic map has ${levels.length} distinct levels below ${LEVEL_CEILING} (< ${MIN_LEVELS})`);
  return fails;
}
