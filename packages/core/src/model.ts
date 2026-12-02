/**
 * Model artifact (`model.json`, BUILD_SPEC §7.6) and TS inference. Pure: no I/O.
 *
 * model_hash = sha256 (hex) of the RFC 8785 canonical JSON of model.json without the `model_hash` field.
 * Kinds:
 * - `rates`: baseline A (protocol P1 §5–§6): one probability per `${h}|${dex}|${offset_h}` cell, falling back to
 *   `${h}|${dex}` and then `${h}`. M0 is a frozen `rates` model.
 * - `logistic`: baseline B. Schema only; inference is not implemented yet and throws ModelError.
 */
import { z } from "zod";
import { sha256Hex } from "./hash";
import { canonicalize } from "./jcs";
import { HEADS_H, type HeadH, P_DEATH_MAX, P_DEATH_MIN } from "./records";
import { MODEL_FORMAT } from "./versions";

export class ModelError extends Error {
  override name = "ModelError";
}

const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const Prob = z.number().min(0).max(1);
const RateKey = z.string().regex(/^(24|72|168)(\|[a-z0-9-]+(\|(1|6|24|72))?)?$/, "rate key: h[|dex[|offset_h]]");
/** Loss given death / survivor loss by cohort `${dex}|${quote}` with a default. */
const CohortTable = z.strictObject({ by_cohort: z.record(z.string(), Prob), default: Prob });

const Common = {
  format: z.literal(MODEL_FORMAT),
  model_hash: Hex64,
  feature_version: z.string().regex(/^F\d+$/),
  label_version: z.string().regex(/^L\d+$/),
  features: z.array(z.string()),
  lgd: CohortTable,
  survivor_loss: CohortTable,
};

export const RatesModel = z.looseObject({
  ...Common,
  kind: z.literal("rates"),
  rates: z.record(RateKey, Prob),
});
export const LogisticModel = z.looseObject({
  ...Common,
  kind: z.literal("logistic"),
  logistic: z.strictObject({
    mean: z.array(z.number()),
    scale: z.array(z.number()),
    coef: z.array(z.number()),
    intercept: z.number(),
  }),
});
export const Model = z.discriminatedUnion("kind", [RatesModel, LogisticModel]);
export type Model = z.infer<typeof Model>;

/** sha256 of JCS(model without `model_hash`). Throws JcsError on non-JSON values. */
export async function computeModelHash(model: Record<string, unknown>): Promise<string> {
  const { model_hash: _ignored, ...rest } = model;
  return sha256Hex(canonicalize(rest));
}

/** Parse model.json and check its hash (and, if given, the expected hash). Throws ModelError. */
export async function loadModel(json: unknown, expectedHash?: string): Promise<Model> {
  const parsed = Model.safeParse(json);
  if (!parsed.success) throw new ModelError(`invalid model.json: ${z.prettifyError(parsed.error)}`);
  const hash = await computeModelHash(json as Record<string, unknown>);
  if (hash !== parsed.data.model_hash) throw new ModelError("model_hash does not match the model content");
  if (expectedHash !== undefined && hash !== expectedHash) throw new ModelError("model_hash differs from MODEL_HASH");
  if (parsed.data.kind === "rates") {
    for (const h of HEADS_H)
      if (parsed.data.rates[String(h)] === undefined) throw new ModelError(`rates model lacks the head fallback ${h}`);
  }
  return parsed.data;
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
  lgd: number;
  survivorLoss: number;
  /** p·LGD + (1 − p)·Ls (BUILD_SPEC §7.8 without slippage). */
  elFrac: number;
  /** Rate cell used (rates kind). */
  cell: string | null;
};

const clipP = (p: number) => Math.min(P_DEATH_MAX, Math.max(P_DEATH_MIN, p));

/** Baseline A lookup with the protocol §6 fallbacks. */
export function rateFor(
  rates: Record<string, number>,
  h: number,
  dex: string,
  offsetH: number,
): { p: number; cell: string } {
  for (const cell of [`${h}|${dex}|${offsetH}`, `${h}|${dex}`, `${h}`]) {
    const p = rates[cell];
    if (p !== undefined) return { p, cell };
  }
  throw new ModelError(`no rate for head ${h}`);
}

export function cohortValue(t: z.infer<typeof CohortTable>, dex: string, quote: string): number {
  return t.by_cohort[`${dex}|${quote}`] ?? t.default;
}

export function predictHead(model: Model, x: HeadPredictionInput): HeadPrediction {
  let raw: number;
  let cell: string | null = null;
  if (model.kind === "rates") {
    const r = rateFor(model.rates, x.h, x.dex, x.offsetH);
    raw = r.p;
    cell = r.cell;
  } else {
    throw new ModelError("logistic inference is not implemented");
  }
  if (!Number.isFinite(raw)) throw new ModelError("model produced a non-finite probability");
  const p = clipP(raw);
  const lgd = cohortValue(model.lgd, x.dex, x.quote);
  const survivorLoss = cohortValue(model.survivor_loss, x.dex, x.quote);
  return { p, lgd, survivorLoss, elFrac: p * lgd + (1 - p) * survivorLoss, cell };
}
