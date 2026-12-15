/**
 * Model artifact (`model.json`, BUILD_SPEC §7.6) and TS inference. Pure: no I/O.
 *
 * model_hash = sha256 (hex) of the RFC 8785 canonical JSON of model.json without the `model_hash` field.
 * One model.json carries every head (24, 72, 168 h). Kinds:
 * - `rates`: baseline A (protocol P1 §5–§6). Cells `${h}|${dex}|${offset_h}` → `${h}|${dex}` → `${h}`, each
 *   `{p, n}`; a cell with n < 30 is skipped (falls back). M0 is a frozen `rates` model; its p_a is its own p.
 * - `lightgbm`: `heads[h]` is a LightGBM binary booster (trimmed `dump_model()`) plus isotonic calibration, or
 *   `{kind: "baseline_a"}` (p = baseline A for a head that could not be trained). Baseline B lives in
 *   `baseline_b.heads[h]`.
 * - `logistic`: baseline B shipped as the main model (protocol §9); `heads[h]` is logistic + isotonic or
 *   `{kind: "baseline_a"}`; p_b is its own p.
 * Trained kinds must embed the frozen baseline A (`baseline_a`) and the fold cut times (`splits`, §6); both are
 * covered by model_hash and fill p_a / p_b in every record (protocol §2, §5).
 *
 * Evaluation (parity with ml/ within 1e-9 raw and 1e-12 calibrated, BUILD_SPEC §7.6): LightGBM numerical `<=`
 * splits with `default_left` and missing_type None / NaN / Zero, leaf values summed in tree order, sigmoid, then
 * isotonic linear interpolation clipped to the end knots.
 */
import { z } from "zod";
import { F1_FEATURES } from "./features";
import { sha256Hex } from "./hash";
import { canonicalize } from "./jcs";
import { HEADS_H, type HeadH, P_DEATH_MAX, P_DEATH_MIN } from "./records";
import { FEATURE_VERSION, LABEL_VERSION, MODEL_FORMAT } from "./versions";

export class ModelError extends Error {
  override name = "ModelError";
}

/** Protocol P1 §6: a cell with fewer than 30 rows falls back. */
export const MIN_CELL_ROWS = 30;
/** Protocol P1 §5 caps for the main model. */
export const MAX_TREES = 400;
export const MAX_LEAVES = 31;
/** LightGBM kZeroThreshold (1e-35f) as a double. */
export const LGB_ZERO_THRESHOLD = 1.0000000180025095e-35;

const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const Prob = z.number().min(0).max(1);
const Int = z.number().int();
const RateKey = z.string().regex(/^(24|72|168)(\|[a-z0-9-]+(\|(1|6|24|72))?)?$/, "rate key: h[|dex[|offset_h]]");
const RateCell = z.strictObject({ p: Prob, n: z.number().int().nonnegative() });
const RatesTable = z.record(RateKey, RateCell);
export type RatesTable = z.infer<typeof RatesTable>;
/** Loss given death / survivor loss by cohort `${dex}|${quote}` with a default. */
const CohortTable = z.strictObject({ by_cohort: z.record(z.string(), Prob), default: Prob });

/** Baseline B: NaN → train-fold median plus missing indicators for `missing` features, standardized, L2. */
const LogisticParams = z.strictObject({
  median: z.array(z.number()),
  mean: z.array(z.number()),
  scale: z.array(z.number()),
  coef: z.array(z.number()),
  missing: z.array(z.number().int().nonnegative()),
  missing_coef: z.array(z.number()),
  intercept: z.number(),
});
export type LogisticParams = z.infer<typeof LogisticParams>;

const Isotonic = z.strictObject({
  kind: z.literal("isotonic"),
  x: z.array(z.number()).min(1),
  y: z.array(Prob).min(1),
});
export type Isotonic = z.infer<typeof Isotonic>;

export type LgbLeaf = { leaf_value: number };
export type LgbSplit = {
  split_feature: number;
  threshold: number;
  decision_type: "<=";
  default_left: boolean;
  missing_type: "None" | "NaN" | "Zero";
  left_child: LgbNode;
  right_child: LgbNode;
};
export type LgbNode = LgbLeaf | LgbSplit;
const LgbLeafSchema = z.strictObject({ leaf_value: z.number() });
const LgbSplitSchema = z.strictObject({
  split_feature: z.number().int().nonnegative(),
  threshold: z.number(),
  decision_type: z.literal("<="),
  default_left: z.boolean(),
  missing_type: z.enum(["None", "NaN", "Zero"]),
  get left_child(): z.ZodType<LgbNode> {
    return LgbNodeSchema;
  },
  get right_child(): z.ZodType<LgbNode> {
    return LgbNodeSchema;
  },
});
const LgbNodeSchema: z.ZodType<LgbNode> = z.union([LgbLeafSchema, LgbSplitSchema]);
/** Trimmed `Booster.dump_model()`: the fields inference needs. */
const LgbDump = z.strictObject({
  version: z.string(),
  objective: z.literal("binary sigmoid:1"),
  num_tree_per_iteration: z.literal(1),
  max_feature_idx: Int,
  feature_names: z.array(z.string()),
  monotone_constraints: z.array(Int),
  tree_info: z.array(
    z.strictObject({
      tree_index: Int,
      num_leaves: Int,
      shrinkage: z.number(),
      tree_structure: LgbNodeSchema,
    }),
  ),
});
export type LgbDump = z.infer<typeof LgbDump>;

const BaselineAHead = z.strictObject({ kind: z.literal("baseline_a") });
const LightgbmHead = z.strictObject({ kind: z.literal("lightgbm"), lightgbm: LgbDump, calibration: Isotonic });
const LogisticHead = z.strictObject({ kind: z.literal("logistic"), logistic: LogisticParams, calibration: Isotonic });
const BaselineBHead = z.strictObject({ logistic: LogisticParams, calibration: Isotonic });
export type HeadModel =
  | z.infer<typeof BaselineAHead>
  | z.infer<typeof LightgbmHead>
  | z.infer<typeof LogisticHead>
  | z.infer<typeof BaselineBHead>;
const heads = <T extends z.ZodType>(head: T) => z.strictObject({ "24": head, "72": head, "168": head });
const LossHead = z.union([z.literal(24), z.literal(72), z.literal(168)]);
const Splits = z.strictObject({ T_a: Int, T_cut: Int, T_end: Int });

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
const Trained = {
  ...Common,
  baseline_a: z.strictObject({ rates: RatesTable }),
  /** 90th percentile of loss given death by cohort (Tail(S), BUILD_SPEC §7.8); same dead rows as `lgd`. */
  lgd_p90: CohortTable,
  splits: Splits,
  /** Head whose train-fold rows estimated lgd, lgd_p90 and survivor_loss (rule S1, ADR 004). */
  loss_head: LossHead,
};

/** `loss_head` is optional for rates models: M0 / M0.1 predate it; absent means 24 h (their losses come from 24 h pilot rows). */
export const RatesModel = z.looseObject({
  ...Common,
  kind: z.literal("rates"),
  rates: RatesTable,
  loss_head: LossHead.optional(),
  /** M0 / M0.1 have none, so they give no tail loss; the baseline A model of ADR 012 carries M1's. */
  lgd_p90: CohortTable.optional(),
});
export const LightgbmModel = z.looseObject({
  ...Trained,
  kind: z.literal("lightgbm"),
  heads: heads(z.discriminatedUnion("kind", [LightgbmHead, BaselineAHead])),
  baseline_b: z
    .strictObject({
      heads: z.strictObject({
        "24": BaselineBHead.optional(),
        "72": BaselineBHead.optional(),
        "168": BaselineBHead.optional(),
      }),
    })
    .optional(),
});
export const LogisticModel = z.looseObject({
  ...Trained,
  kind: z.literal("logistic"),
  heads: heads(z.discriminatedUnion("kind", [LogisticHead, BaselineAHead])),
});
export const Model = z.discriminatedUnion("kind", [RatesModel, LightgbmModel, LogisticModel]);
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

function checkIsotonic(c: Isotonic, what: string): void {
  const { x, y } = c;
  if (x.length !== y.length) throw new ModelError(`${what}: isotonic x and y differ in length`);
  for (let i = 1; i < x.length; i++) {
    if (!((x[i] as number) > (x[i - 1] as number))) throw new ModelError(`${what}: isotonic x not strictly increasing`);
    if ((y[i] as number) < (y[i - 1] as number)) throw new ModelError(`${what}: isotonic y decreasing`);
  }
}

function checkLogistic(p: LogisticParams, nf: number, what: string): void {
  for (const k of ["median", "mean", "scale", "coef"] as const)
    if (p[k].length !== nf) throw new ModelError(`${what}: logistic ${k} has ${p[k].length} values, need ${nf}`);
  if (p.scale.some((s) => !(s !== 0))) throw new ModelError(`${what}: logistic scale must be non-zero`);
  if (p.missing.length !== p.missing_coef.length) throw new ModelError(`${what}: missing / missing_coef lengths`);
  if (new Set(p.missing).size !== p.missing.length || p.missing.some((j) => j >= nf))
    throw new ModelError(`${what}: missing indices must be unique feature indices`);
}

function checkLightgbm(d: LgbDump, features: readonly string[], what: string): void {
  if (d.feature_names.length !== features.length || d.feature_names.some((n, i) => n !== features[i]))
    throw new ModelError(`${what}: booster feature names differ from model features`);
  if (d.max_feature_idx !== features.length - 1) throw new ModelError(`${what}: max_feature_idx mismatch`);
  if (d.tree_info.length > MAX_TREES) throw new ModelError(`${what}: more than ${MAX_TREES} trees`);
  for (const t of d.tree_info) {
    if (t.num_leaves > MAX_LEAVES) throw new ModelError(`${what}: tree ${t.tree_index} has > ${MAX_LEAVES} leaves`);
    const stack: LgbNode[] = [t.tree_structure];
    let leaves = 0;
    for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
      if ("leaf_value" in n) leaves++;
      else {
        if (n.split_feature > d.max_feature_idx) throw new ModelError(`${what}: split on unknown feature`);
        stack.push(n.left_child, n.right_child);
      }
    }
    if (leaves !== t.num_leaves) throw new ModelError(`${what}: tree ${t.tree_index} leaf count mismatch`);
  }
}

function checkTrained(m: Exclude<Model, { kind: "rates" }>): void {
  if (m.features.length !== F1_FEATURES.length || m.features.some((f, i) => f !== F1_FEATURES[i]))
    throw new ModelError("model features differ from F1 (names and order)");
  const { T_a, T_cut, T_end } = m.splits;
  if (!(T_a < T_cut && T_cut <= T_end)) throw new ModelError("splits: need T_a < T_cut <= T_end");
  const nf = m.features.length;
  for (const h of HEADS_H) {
    const head = m.heads[`${h}`];
    const what = `heads.${h}`;
    if (head.kind === "lightgbm") checkLightgbm(head.lightgbm, m.features, what);
    if (head.kind === "logistic") checkLogistic(head.logistic, nf, what);
    if (head.kind !== "baseline_a") checkIsotonic(head.calibration, what);
    if (m.kind === "lightgbm") {
      const b = m.baseline_b?.heads[`${h}`];
      if (b !== undefined) {
        checkLogistic(b.logistic, nf, `baseline_b.${h}`);
        checkIsotonic(b.calibration, `baseline_b.${h}`);
      }
    }
  }
}

/** The card's data block as far as the backfill ruling needs it (ADR 007). */
const CardData = z.looseObject({
  card: z
    .looseObject({
      data: z
        .looseObject({ backfill_rows: z.unknown().optional(), protocol_deviation: z.unknown().optional() })
        .optional(),
    })
    .optional(),
});

/** ADR 007 ruling: backfill rows are descriptive only. A model whose card saw any backfill row (or records a
 * protocol deviation) is never loaded, so it can be neither committed nor served. Throws ModelError. */
export function assertNoBackfill(json: unknown): void {
  const c = CardData.safeParse(json);
  if (!c.success) throw new ModelError("model card is malformed (card.data must be an object)");
  const data = c.data.card?.data;
  if (data === undefined) return;
  const n = data.backfill_rows;
  if ((n !== undefined && n !== 0) || data.protocol_deviation !== undefined) {
    throw new ModelError("model card reports backfill rows (ADR 007: descriptive only); refusing the model");
  }
}

/** Parse model.json and check versions and its hash (and, if given, the expected hash). Throws ModelError. */
export async function loadModel(json: unknown, expectedHash?: string): Promise<Model> {
  const parsed = Model.safeParse(json);
  if (!parsed.success) throw new ModelError(`invalid model.json: ${z.prettifyError(parsed.error)}`);
  assertNoBackfill(json);
  const hash = await computeModelHash(json as Record<string, unknown>);
  if (hash !== parsed.data.model_hash) throw new ModelError("model_hash does not match the model content");
  if (expectedHash !== undefined && hash !== expectedHash) throw new ModelError("model_hash differs from MODEL_HASH");
  const m = parsed.data;
  const allowSmall = m.allow_small_head_cells === true;
  if (m.kind === "rates") checkHeads(m.rates, allowSmall, "rates");
  else {
    checkHeads(m.baseline_a.rates, allowSmall, "baseline_a");
    checkTrained(m);
  }
  return m;
}

// ── Evaluation (mirrors ml/src/rugml: lgbm.lgbm_raw, logistic.logistic_raw, calibrate.isotonic_eval) ──

/** LightGBM raw score (log-odds): per tree, numerical `<=` splits with LightGBM's missing handling; leaf values
 * summed in tree order starting from 0 (the init score is inside the first tree's leaves). */
export function lightgbmRaw(dump: LgbDump, x: readonly number[]): number {
  let total = 0;
  for (const t of dump.tree_info) {
    let n: LgbNode = t.tree_structure;
    while (!("leaf_value" in n)) {
      let f = x[n.split_feature];
      if (f === undefined) throw new ModelError(`feature index ${n.split_feature} out of range`);
      if (Number.isNaN(f) && n.missing_type !== "NaN") f = 0;
      const toDefault =
        (n.missing_type === "Zero" && f >= -LGB_ZERO_THRESHOLD && f <= LGB_ZERO_THRESHOLD) ||
        (n.missing_type === "NaN" && Number.isNaN(f));
      const left = toDefault ? n.default_left : f <= n.threshold;
      n = left ? n.left_child : n.right_child;
    }
    total += n.leaf_value;
  }
  return total;
}

/** Baseline B logit: intercept, then standardized features (NaN → median), then missing indicators. */
export function logisticRaw(p: LogisticParams, x: readonly number[]): number {
  let z = p.intercept;
  for (let j = 0; j < x.length; j++) {
    const xj = x[j] as number;
    const v = Number.isNaN(xj) ? (p.median[j] as number) : xj;
    z += (p.coef[j] as number) * ((v - (p.mean[j] as number)) / (p.scale[j] as number));
  }
  for (let k = 0; k < p.missing.length; k++) {
    z += (p.missing_coef[k] as number) * (Number.isNaN(x[p.missing[k] as number] as number) ? 1 : 0);
  }
  return z;
}

export const sigmoid = (z: number): number => 1 / (1 + Math.exp(-z));

/** Isotonic map: clipped to the end knots, linear between the knots x0 ≤ v < x1. */
export function isotonic(c: Isotonic, v: number): number {
  const { x, y } = c;
  const n = x.length;
  if (v <= (x[0] as number)) return y[0] as number;
  if (v >= (x[n - 1] as number)) return y[n - 1] as number;
  let lo = 0;
  let hi = n - 1; // x[lo] <= v < x[hi]
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
    if ((x[mid] as number) <= v) lo = mid;
    else hi = mid;
  }
  const x0 = x[lo] as number;
  const y0 = y[lo] as number;
  return y0 + ((v - x0) * ((y[hi] as number) - y0)) / ((x[hi] as number) - x0);
}

export type Scored = { raw: number; pRaw: number; pCal: number };

/** Score one trained head (main or baseline B); null for a `baseline_a` head. */
export function scoreHead(head: HeadModel, x: readonly number[]): Scored | null {
  if ("kind" in head && head.kind === "baseline_a") return null;
  let raw: number;
  if ("lightgbm" in head) raw = lightgbmRaw(head.lightgbm, x);
  else if ("logistic" in head) raw = logisticRaw(head.logistic, x);
  else throw new ModelError("unknown head model");
  const pRaw = sigmoid(raw);
  return { raw, pRaw, pCal: isotonic(head.calibration, pRaw) };
}

export type HeadPredictionInput = {
  h: HeadH;
  dex: string;
  quote: string;
  offsetH: number;
  /** F1 values in F1 order, NaN for missing (FeatureVector.values). Ignored by a rates model. */
  features: readonly number[];
};
export type HeadPrediction = {
  /** Clipped to [0.001, 0.999]. */
  p: number;
  /** Frozen baseline A / B probabilities for the record (null if no frozen version). */
  pA: number | null;
  pB: number | null;
  lgd: number;
  /** LGD 90th percentile for Tail(S); null for a rates model (M0 has no p90 table). */
  lgdP90: number | null;
  survivorLoss: number;
  /** p·LGD + (1 − p)·Ls (BUILD_SPEC §7.8 without slippage). */
  elFrac: number;
  /** Rate cell used when p comes from baseline A (rates kind or a `baseline_a` head), else null. */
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

function finiteP(p: number): number {
  if (!Number.isFinite(p)) throw new ModelError("model produced a non-finite probability");
  return clipP(p);
}

export function predictHead(model: Model, x: HeadPredictionInput): HeadPrediction {
  const lgd = cohortValue(model.lgd, x.dex, x.quote);
  const lgdP90 = model.lgd_p90 === undefined ? null : cohortValue(model.lgd_p90, x.dex, x.quote);
  const survivorLoss = cohortValue(model.survivor_loss, x.dex, x.quote);
  const out = (p: number, pA: number | null, pB: number | null, cell: string | null): HeadPrediction => ({
    p,
    pA,
    pB,
    lgd,
    lgdP90,
    survivorLoss,
    elFrac: p * lgd + (1 - p) * survivorLoss,
    cell,
  });
  if (model.kind === "rates") {
    // A rates model IS baseline A (protocol §5): p_a is its own p; no frozen baseline B accompanies it.
    const r = rateFor(model.rates, x.h, x.dex, x.offsetH);
    const p = finiteP(r.p);
    return out(p, p, null, r.cell);
  }
  if (x.features.length !== model.features.length)
    throw new ModelError(`expected ${model.features.length} features, got ${x.features.length}`);
  const a = rateFor(model.baseline_a.rates, x.h, x.dex, x.offsetH);
  const pA = finiteP(a.p);
  const s = scoreHead(model.heads[`${x.h}`], x.features);
  const p = s === null ? pA : finiteP(s.pCal);
  const cell = s === null ? a.cell : null;
  // A logistic model IS baseline B: p_b is its own p (null on a baseline_a head).
  if (model.kind === "logistic") return out(p, pA, s === null ? null : p, cell);
  const bHead = model.baseline_b?.heads[`${x.h}`];
  const b = bHead === undefined ? null : scoreHead(bHead, x.features);
  return out(p, pA, b === null ? null : finiteP(b.pCal), cell);
}

/** Head whose rows estimated the model's losses (rule S1); a rates model without `loss_head` means 24 h. */
export function lossHeadOf(model: Model): HeadH {
  return model.loss_head ?? 24;
}
