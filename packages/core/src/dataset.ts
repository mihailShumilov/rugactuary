/**
 * Training rows for `ml/` (format `rug-actuary-rows/v1`, ml/src/rugml/dataset.py). Pure: no I/O.
 *
 * One JSONL line per (prediction record or backfill row) and head. Forward rows are committed prediction records
 * joined with their outcome and committed feature vector. Backfill rows (ADR 007) carry `source = "backfill"` and a
 * provenance block; they are never committed forecasts and never training data (descriptive only: cohort context,
 * feature sanity). Their `status` is strict L1 (dead | unresolvable, never alive: the reserve was not observed);
 * the price / inactivity view is `provenance.status_pi`.
 */
import { z } from "zod";
import { F1_FEATURES } from "./features";
import { windowEnd } from "./labels";
import { HEADS_H, type HeadH, roundDp } from "./records";
import { DECISION_OFFSETS_H } from "./versions";

export const ROWS_FORMAT = "rug-actuary-rows/v1" as const;

const Prob = z.number().min(0).max(1).nullable();
const Int = z.number().int();

export const BackfillProvenance = z.strictObject({
  label_variant: z.literal("L1-PI"),
  /** L1-PI outcome: L1 conditions price / inactivity only. */
  status_pi: z.enum(["dead", "alive", "unresolvable"]),
  strict_l1: z.enum(["dead", "unresolvable:reserve", "unresolvable:ohlcv"]),
  reserve_observed: z.literal(false),
  scope_reserve: z.enum(["proxy", "none"]),
  min_vol_6h_usd: z.number().nullable(),
  /** The offset's proxy rule applied to the row (mode, threshold, precision, recall). */
  proxy: z.record(z.string(), z.unknown()),
  vol_6h_usd: z.number(),
  trades_6h: Int,
  price_t0: z.number(),
  features_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  run_id: z.string(),
  raw_keys: z.array(z.string()),
  trades_prefix: z.string(),
});
export type BackfillProvenance = z.infer<typeof BackfillProvenance>;

export const ForwardProvenance = z.strictObject({
  commit_batch: z.string(),
  resolve_batch: z.string(),
  features_sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

const Base = {
  prediction_id: z.string().min(1),
  pool: z.string().min(1),
  pool_created_at: Int,
  dex: z.enum(["pumpswap", "meteora-damm-v2"]),
  quote: z.string().min(1),
  offset_h: z.union(DECISION_OFFSETS_H.map((h) => z.literal(h))),
  t0: Int,
  h: z.union(HEADS_H.map((h) => z.literal(h))),
  s: Int,
  e: Int,
  status: z.enum(["dead", "alive", "unresolvable"]),
  death_reason: z.enum(["price", "reserve", "delisted", "inactive"]).nullable(),
  loss_frac: Prob,
  model: z.string().nullable(),
  p_death: Prob,
  p_a: Prob,
  p_b: Prob,
  features: z.record(z.string(), z.number().nullable()),
};

export const DatasetRow = z
  .discriminatedUnion("source", [
    z.strictObject({ ...Base, source: z.literal("forward"), provenance: ForwardProvenance }),
    z.strictObject({ ...Base, source: z.literal("backfill"), provenance: BackfillProvenance }),
  ])
  .superRefine((r, ctx) => {
    const names = Object.keys(r.features);
    if (names.length !== F1_FEATURES.length || !F1_FEATURES.every((n) => n in r.features))
      ctx.addIssue({ code: "custom", message: "features must have exactly the F1 names" });
    if (r.e !== windowEnd(r.s, r.h)) ctx.addIssue({ code: "custom", message: "e != floor_to_hour(s + h)" });
    if (!(r.pool_created_at <= r.t0 && r.t0 <= r.s))
      ctx.addIssue({ code: "custom", message: "need pool_created_at <= t0 <= s" });
    if (r.source === "backfill") {
      if (r.model !== null || r.p_death !== null || r.p_a !== null || r.p_b !== null)
        ctx.addIssue({ code: "custom", message: "backfill rows carry no model or probabilities" });
      const pr = r.provenance;
      if (r.status !== strictL1Status(pr.strict_l1))
        ctx.addIssue({ code: "custom", message: "backfill status must be the strict L1 status (never alive)" });
      if ((pr.status_pi === "dead") !== (pr.strict_l1 === "dead"))
        ctx.addIssue({ code: "custom", message: "status_pi dead iff strict L1 dead" });
    }
  });
export type DatasetRow = z.infer<typeof DatasetRow>;

/** Canonical feature JSON (`{name: number|null}`) → object with exactly the F1 names. */
export function featuresFromJson(json: string): Record<string, number | null> {
  const obj = z.record(z.string(), z.number().nullable()).parse(JSON.parse(json));
  const out: Record<string, number | null> = {};
  for (const n of F1_FEATURES) {
    if (!(n in obj)) throw new Error(`feature ${n} missing`);
    out[n] = obj[n] ?? null;
  }
  return out;
}

/** loss_frac = 1 − end_price_ratio clipped to [0, 1], 6 dp (protocol §3 derived field); null without a ratio. */
export function lossFracOf(endPriceRatio: number | null): number | null {
  return endPriceRatio === null ? null : roundDp(Math.min(1, Math.max(0, 1 - endPriceRatio)));
}

/** Strict L1 status of a backfill row: dead by price / inactivity, otherwise unresolvable (reserve or OHLCV). */
export function strictL1Status(strict: BackfillProvenance["strict_l1"]): "dead" | "unresolvable" {
  return strict === "dead" ? "dead" : "unresolvable";
}

export const backfillRowId = (pool: string, offsetH: number, h: HeadH) => `bf:${pool}:${offsetH}:${h}`;

/** Serialize rows as JSONL after validating each one (a bad row throws; nothing is coerced). */
export function rowsToJsonl(rows: readonly unknown[]): string {
  return rows.map((r) => `${JSON.stringify(DatasetRow.parse(r))}\n`).join("");
}
