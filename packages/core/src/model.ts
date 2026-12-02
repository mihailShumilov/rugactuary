/**
 * Model artifact (`model.json`, BUILD_SPEC §7.6) and TS inference. Pure: no I/O.
 *
 * model_hash = sha256 (hex) of the RFC 8785 canonical JSON of model.json without the `model_hash` field.
 * Kinds:
 * - `rates`: baseline A (protocol P1 §5–§6). Cells `${h}|${dex}|${offset_h}` → `${h}|${dex}` → `${h}`, each
 *   `{p, n}`; a cell with n < 30 is skipped (falls back). M0 is a frozen `rates` model; its p_a is its own p.
 * - `logistic`: schema only; inference is not implemented yet and throws ModelError. A non-rates model must embed
 *   its frozen baseline A (`baseline_a`, a rates table) and may embed baseline B (`baseline_b`); both are covered
 *   by model_hash and fill p_a / p_b in every record (protocol §2, §5).
 */
import { z } from "zod";
import { sha256Hex } from "./hash";
import { canonicalize } from "./jcs";
import { HEADS_H, type HeadH, P_DEATH_MAX, P_DEATH_MIN } from "./records";
import { FEATURE_VERSION, LABEL_VERSION, MODEL_FORMAT } from "./versions";

export class ModelError extends Error {
  override name = "ModelError";
}

/** Protocol P1 §6: a cell with fewer than 30 rows falls back. */
export const MIN_CELL_ROWS = 30;

const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const Prob = z.number().min(0).max(1);
const RateKey = z.string().regex(/^(24|72|168)(\|[a-z0-9-]+(\|(1|6|24|72))?)?$/, "rate key: h[|dex[|offset_h]]");
const RateCell = z.strictObject({ p: Prob, n: z.number().int().nonnegative() });
const RatesTable = z.record(RateKey, RateCell);
export type RatesTable = z.infer<typeof RatesTable>;
/** Loss given death / survivor loss by cohort `${dex}|${quote}` with a default. */
const CohortTable = z.strictObject({ by_cohort: z.record(z.string(), Prob), default: Prob });
const LogisticParams = z.strictObject({
  mean: z.array(z.number()),
  scale: z.array(z.number()),
  coef: z.array(z.number()),
  intercept: z.number(),
});

const Common = {
  format: z.literal(MODEL_FORMAT),
  model_hash: Hex64,
  feature_version: z.literal(FEATURE_VERSION),
  label_version: z.literal(LABEL_VERSION),
  features: z.array(z.string()),
  lgd: CohortTable,
  survivor_loss: CohortTable,
  /** Head-level cells with n < 30 are accepted only when this is set (and recorded in the model card). */
  allow_small_head_cells: z.boolean().optional(),
};

export const RatesModel = z.looseObject({ ...Common, kind: z.literal("rates"), rates: RatesTable });
export const LogisticModel = z.looseObject({
  ...Common,
  kind: z.literal("logistic"),
  logistic: LogisticParams,
  baseline_a: z.strictObject({ rates: RatesTable }),
  baseline_b: z.strictObject({ logistic: LogisticParams }).optional(),
});
export const Model = z.discriminatedUnion("kind", [RatesModel, LogisticModel]);
export type Model = z.infer<typeof Model>;

/** sha256 of JCS(model without `model_hash`). Throws JcsError on non-JSON values. */
export async function computeModelHash(model: Record<string, unknown>): Promise<string> {
  const { model_hash: _ignored, ...rest } = model;
  return sha256Hex(canonicalize(rest));
}

function checkHeads(rates: RatesTable, allowSmall: boolean, what: string): void {
  for (const h of HEADS_H) {
    const cell = rates[String(h)];
    if (cell === undefined) throw new ModelError(`${what} lacks the head cell ${h}`);
    if (cell.n < MIN_CELL_ROWS && !allowSmall)
      throw new ModelError(`${what} head cell ${h} has n=${cell.n} < ${MIN_CELL_ROWS} (allow_small_head_cells unset)`);
  }
}

/** Parse model.json and check versions and its hash (and, if given, the expected hash). Throws ModelError. */
export async function loadModel(json: unknown, expectedHash?: string): Promise<Model> {
  const parsed = Model.safeParse(json);
  if (!parsed.success) throw new ModelError(`invalid model.json: ${z.prettifyError(parsed.error)}`);
  const hash = await computeModelHash(json as Record<string, unknown>);
  if (hash !== parsed.data.model_hash) throw new ModelError("model_hash does not match the model content");
  if (expectedHash !== undefined && hash !== expectedHash) throw new ModelError("model_hash differs from MODEL_HASH");
  const m = parsed.data;
  const allowSmall = m.allow_small_head_cells === true;
  if (m.kind === "rates") checkHeads(m.rates, allowSmall, "rates");
  else checkHeads(m.baseline_a.rates, allowSmall, "baseline_a");
  return m;
}

export type HeadPredictionInput = {
  h: HeadH;
  dex: string;
  quote: string;
  offsetH: number;
  features: readonly number[];
};
export type HeadPrediction = {
  /** Clipped to [0.001, 0.999]. */
  p: number;
  /** Frozen baseline A / B probabilities for the record (null if no frozen version). */
  pA: number | null;
  pB: number | null;
  lgd: number;
  survivorLoss: number;
  /** p·LGD + (1 − p)·Ls (BUILD_SPEC §7.8 without slippage). */
  elFrac: number;
  /** Rate cell used (rates kind). */
  cell: string | null;
};

const clipP = (p: number) => Math.min(P_DEATH_MAX, Math.max(P_DEATH_MIN, p));

/** Baseline A lookup with the protocol §6 fallbacks; cells with n < 30 are skipped, the head cell is final. */
export function rateFor(rates: RatesTable, h: number, dex: string, offsetH: number): { p: number; cell: string } {
  for (const cell of [`${h}|${dex}|${offsetH}`, `${h}|${dex}`]) {
    const c = rates[cell];
    if (c !== undefined && c.n >= MIN_CELL_ROWS) return { p: c.p, cell };
  }
  const head = rates[`${h}`];
  if (head === undefined) throw new ModelError(`no rate for head ${h}`);
  return { p: head.p, cell: `${h}` };
}

export function cohortValue(t: z.infer<typeof CohortTable>, dex: string, quote: string): number {
  return t.by_cohort[`${dex}|${quote}`] ?? t.default;
}

export function predictHead(model: Model, x: HeadPredictionInput): HeadPrediction {
  if (model.kind !== "rates") {
    // When implemented: p from `logistic`, p_a from rateFor(model.baseline_a.rates, …), p_b from baseline_b.
    throw new ModelError("logistic inference is not implemented");
  }
  const r = rateFor(model.rates, x.h, x.dex, x.offsetH);
  if (!Number.isFinite(r.p)) throw new ModelError("model produced a non-finite probability");
  const p = clipP(r.p);
  const lgd = cohortValue(model.lgd, x.dex, x.quote);
  const survivorLoss = cohortValue(model.survivor_loss, x.dex, x.quote);
  // A rates model IS baseline A (protocol §5): p_a is its own p; no frozen baseline B accompanies it.
  return { p, pA: p, pB: null, lgd, survivorLoss, elFrac: p * lgd + (1 - p) * survivorLoss, cell: r.cell };
}
