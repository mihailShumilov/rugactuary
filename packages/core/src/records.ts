/**
 * Canonical commitment records (BUILD_SPEC §9.1, protocol P1 §2–§3). Pure: no I/O.
 *
 * Rounding before hashing: every float is rounded to 6 decimals, except USD token prices
 * (`price_t0`, `end_price`), which are rounded to 6 significant digits. Long-tail prices are often
 * below 1e-6 USD, so 6 decimals would turn `price_ref` into 0 and break the L1 price rule.
 */
import { z } from "zod";

export const HEADS_H = [24, 72, 168] as const;
export type HeadH = (typeof HEADS_H)[number];
export const P_DEATH_MIN = 0.001;
export const P_DEATH_MAX = 0.999;
/** Protocol P1 §2: the commit must confirm with s − t0 ≤ 3600 s. */
export const COMMIT_WINDOW_S = 3600;

export class RecordError extends Error {
  override name = "RecordError";
}

// ---------- rounding ----------

/** Round to `dp` decimals (default 6); integers and non-finite values pass through; −0 → 0. */
export function roundDp(x: number, dp = 6): number {
  if (!Number.isFinite(x) || Number.isInteger(x)) return x;
  const f = 10 ** dp;
  const r = Math.round(x * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

/** Round to 6 significant digits (prices). */
export function roundSig(x: number, digits = 6): number {
  if (!Number.isFinite(x) || x === 0) return Object.is(x, -0) ? 0 : x;
  const r = Number(x.toPrecision(digits));
  return Object.is(r, -0) ? 0 : r;
}

const isDp6 = (x: number) => roundDp(x) === x;
const isSig6 = (x: number) => roundSig(x) === x;

// ---------- primitives ----------

const Hex64 = z.string().regex(/^[0-9a-f]{64}$/, "64 lowercase hex chars");
const Base58Address = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, "base58 address");
/** Batch ids appear in memos (`|` separated), R2 keys and prediction ids. */
export const BatchId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/, "batch id");
const UnixSeconds = z.number().int().nonnegative();
const Float6 = z.number().finite().refine(isDp6, "must be rounded to 6 decimals");
const Price6 = z.number().finite().nonnegative().refine(isSig6, "must be rounded to 6 significant digits");
const Prob = Float6.pipe(z.number().min(0).max(1));
const Head = z.union([z.literal(24), z.literal(72), z.literal(168)]);
const OffsetH = z.union([z.literal(1), z.literal(6), z.literal(24), z.literal(72)]);

// ---------- ids ----------

export function predictionId(batch: string, pool: string, h: HeadH): string {
  return `${batch}:${pool}:${h}`;
}

/** Batch ids may contain `:`; pool addresses (base58) and heads never do, so parse from the right. */
export function parsePredictionId(id: string): { batch: string; pool: string; h: HeadH } {
  const parts = id.split(":");
  const hRaw = parts.pop();
  const pool = parts.pop();
  const batch = parts.join(":");
  const parsed = z
    .object({ batch: BatchId, pool: Base58Address, h: z.coerce.number().pipe(Head) })
    .safeParse({ batch, pool, h: hRaw });
  if (!parsed.success) throw new RecordError(`invalid prediction id: ${id}`);
  return parsed.data;
}

// ---------- prediction record ----------

export const PredictionRecord = z.strictObject({
  v: z.literal(1),
  kind: z.literal("prediction"),
  batch: BatchId,
  pool: Base58Address,
  mint: Base58Address,
  dex: z.enum(["pumpswap", "meteora-damm-v2"]),
  quote: z.enum(["SOL", "USDC", "RWA_STOCK"]),
  t0: UnixSeconds,
  offset_h: OffsetH,
  model: Hex64,
  fv: z.string().regex(/^F\d+$/),
  lv: z.string().regex(/^L\d+$/),
  features_sha256: Hex64,
  h: Head,
  p_death: Float6.pipe(z.number().min(P_DEATH_MIN).max(P_DEATH_MAX)),
  p_a: Prob.nullable(),
  p_b: Prob.nullable(),
  gt_score_t0: Float6.nullable(),
  lgd: Prob,
  el_frac: Prob,
  price_t0: Price6.pipe(z.number().positive()),
  reserve_t0: Float6.pipe(z.number().nonnegative()),
});
export type PredictionRecord = z.infer<typeof PredictionRecord>;

/** Inputs shared by the three heads of one decision point (unrounded). */
export type DecisionPointInput = {
  batch: string;
  pool: string;
  mint: string;
  dex: PredictionRecord["dex"];
  quote: PredictionRecord["quote"];
  t0: number;
  offsetH: PredictionRecord["offset_h"];
  model: string;
  fv: string;
  lv: string;
  featuresSha256: string;
  gtScoreT0: number | null;
  priceT0: number;
  reserveT0: number;
};

/** Per-head model outputs (unrounded, unclipped). */
export type HeadInput = { pDeath: number; pA: number | null; pB: number | null; lgd: number; elFrac: number };

const clip = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const nullable = <T, U>(x: T | null, f: (x: T) => U): U | null => (x === null ? null : f(x));

/** One record for one head: clip p_death, round, validate. Throws RecordError on invalid input. */
export function buildPredictionRecord(dp: DecisionPointInput, h: HeadH, head: HeadInput): PredictionRecord {
  if (!Number.isFinite(head.pDeath)) throw new RecordError("p_death must be finite");
  const raw = {
    v: 1,
    kind: "prediction",
    batch: dp.batch,
    pool: dp.pool,
    mint: dp.mint,
    dex: dp.dex,
    quote: dp.quote,
    t0: dp.t0,
    offset_h: dp.offsetH,
    model: dp.model,
    fv: dp.fv,
    lv: dp.lv,
    features_sha256: dp.featuresSha256,
    h,
    p_death: roundDp(clip(head.pDeath, P_DEATH_MIN, P_DEATH_MAX)),
    p_a: nullable(head.pA, roundDp),
    p_b: nullable(head.pB, roundDp),
    gt_score_t0: nullable(dp.gtScoreT0, roundDp),
    lgd: roundDp(head.lgd),
    el_frac: roundDp(head.elFrac),
    price_t0: roundSig(dp.priceT0),
    reserve_t0: roundDp(dp.reserveT0),
  };
  const parsed = PredictionRecord.safeParse(raw);
  if (!parsed.success) throw new RecordError(`invalid prediction record: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** Protocol P1 §2: one record per head H ∈ {24, 72, 168}, same t0 / features / price / reserve. */
export function buildPredictionRecords(dp: DecisionPointInput, heads: Record<HeadH, HeadInput>): PredictionRecord[] {
  return HEADS_H.map((h) => buildPredictionRecord(dp, h, heads[h]));
}

// ---------- outcome record ----------

export const OutcomeRecord = z
  .strictObject({
    v: z.literal(1),
    kind: z.literal("outcome"),
    prediction_id: z.string().min(1),
    h: Head,
    status: z.enum(["dead", "alive", "unresolvable"]),
    reason: z.enum(["ohlcv", "reserve"]).nullable(),
    died: z.boolean().nullable(),
    death_time: UnixSeconds.nullable(),
    death_reason: z.enum(["price", "reserve", "delisted", "inactive"]).nullable(),
    end_price: Price6.nullable(),
    end_price_ratio: Float6.pipe(z.number().nonnegative()).nullable(),
    end_reserve_usd: Float6.pipe(z.number().nonnegative()).nullable(),
    tail_volume_usd: Float6.pipe(z.number().nonnegative()).nullable(),
    reserve_observed_at: UnixSeconds.nullable(),
  })
  .superRefine((r, ctx) => {
    const bad = (message: string) => ctx.addIssue({ code: "custom", message });
    try {
      if (parsePredictionId(r.prediction_id).h !== r.h) bad("h does not match prediction_id");
    } catch {
      bad("invalid prediction_id");
    }
    if (r.status === "dead" && !(r.died === true && r.death_reason !== null && r.reason === null))
      bad("dead requires died=true, death_reason, reason=null");
    if (r.status === "alive" && !(r.died === false && r.death_reason === null && r.reason === null))
      bad("alive requires died=false, death_reason=null, reason=null");
    if (r.status === "unresolvable" && !(r.died === null && r.death_reason === null && r.reason !== null))
      bad("unresolvable requires died=null, death_reason=null, reason");
  });
export type OutcomeRecord = z.infer<typeof OutcomeRecord>;

export type OutcomeInput = {
  predictionId: string;
  status: OutcomeRecord["status"];
  reason: OutcomeRecord["reason"];
  deathTime: number | null;
  deathReason: OutcomeRecord["death_reason"];
  endPrice: number | null;
  endPriceRatio: number | null;
  endReserveUsd: number | null;
  tailVolumeUsd: number | null;
  reserveObservedAt: number | null;
};

export function buildOutcomeRecord(o: OutcomeInput): OutcomeRecord {
  const { h } = parsePredictionId(o.predictionId);
  const raw = {
    v: 1,
    kind: "outcome",
    prediction_id: o.predictionId,
    h,
    status: o.status,
    reason: o.reason,
    died: o.status === "unresolvable" ? null : o.status === "dead",
    death_time: o.deathTime,
    death_reason: o.deathReason,
    end_price: nullable(o.endPrice, roundSig),
    end_price_ratio: nullable(o.endPriceRatio, roundDp),
    end_reserve_usd: nullable(o.endReserveUsd, roundDp),
    tail_volume_usd: nullable(o.tailVolumeUsd, roundDp),
    reserve_observed_at: o.reserveObservedAt,
  };
  const parsed = OutcomeRecord.safeParse(raw);
  if (!parsed.success) throw new RecordError(`invalid outcome record: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

// ---------- commit window ----------

/** Protocol P1 §2 / BUILD_SPEC §9.4: t0 ≤ s ≤ t0 + 3600. */
export function withinCommitWindow(t0: number, s: number): boolean {
  return t0 <= s && s - t0 <= COMMIT_WINDOW_S;
}
