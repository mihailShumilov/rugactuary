import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { F1_FEATURES } from "./features";
import {
  computeModelHash,
  isotonic,
  LGB_ZERO_THRESHOLD,
  type LgbDump,
  lightgbmRaw,
  loadModel,
  lossHeadOf,
  ModelError,
  predictHead,
  rateFor,
} from "./model";

type Json = Record<string, unknown> & { model_hash: string };
const c = (p: number, n = 100) => ({ p, n });

async function withHash(body: Record<string, unknown>): Promise<Json> {
  return { ...body, model_hash: await computeModelHash(body) };
}

function m0Body(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    format: "rug-actuary-model/v1",
    model_id: "M0",
    kind: "rates",
    feature_version: "F1",
    label_version: "L1",
    features: [],
    rates: { "24": c(0.4), "24|pumpswap": c(0.5), "24|pumpswap|1": c(0.6), "72": c(0.55), "168": c(0.55) },
    lgd: { by_cohort: { "pumpswap|SOL": 0.9 }, default: 0.8 },
    survivor_loss: { by_cohort: {}, default: 0.1 },
    ...over,
  };
}

describe("model.json", () => {
  it("hash = sha256(JCS without model_hash) and loads", async () => {
    const json = await withHash(m0Body());
    const model = await loadModel(json, json.model_hash);
    expect(model.kind).toBe("rates");
    const reordered = Object.fromEntries(Object.entries(json).reverse());
    expect(await computeModelHash(reordered)).toBe(json.model_hash);
  });

  it("refuses a tampered model or a different MODEL_HASH", async () => {
    const json = await withHash(m0Body());
    await expect(loadModel({ ...json, rates: { ...(json.rates as object), "24": c(0.41) } })).rejects.toThrow(
      ModelError,
    );
    await expect(loadModel(json, "0".repeat(64))).rejects.toThrow(ModelError);
  });

  it("refuses a card that saw backfill rows (ADR 007: descriptive only)", async () => {
    const card = (data: Record<string, unknown>) => m0Body({ card: { data } });
    await expect(loadModel(await withHash(card({ backfill_rows: 12 })))).rejects.toThrow(/backfill/);
    await expect(loadModel(await withHash(card({ protocol_deviation: "x" })))).rejects.toThrow(/backfill/);
    await expect(loadModel(await withHash(card({ backfill_rows: "1" })))).rejects.toThrow(/backfill/);
    expect((await loadModel(await withHash(card({ backfill_rows: 0, rows: 10 })))).kind).toBe("rates");
  });

  it("asserts F1 / L1", async () => {
    await expect(loadModel(await withHash(m0Body({ feature_version: "F2" })))).rejects.toThrow(ModelError);
    await expect(loadModel(await withHash(m0Body({ label_version: "L2" })))).rejects.toThrow(ModelError);
  });

  it("requires every head cell, with n ≥ 30 unless allow_small_head_cells", async () => {
    await expect(loadModel(await withHash(m0Body({ rates: { "24": c(0.1), "72": c(0.1) } })))).rejects.toThrow(/168/);
    const small = { "24": c(0.1, 12), "72": c(0.1), "168": c(0.1) };
    await expect(loadModel(await withHash(m0Body({ rates: small })))).rejects.toThrow(/n=12/);
    const ok = await loadModel(await withHash(m0Body({ rates: small, allow_small_head_cells: true })));
    expect(ok.kind).toBe("rates");
  });

  it("a non-rates model must embed baseline_a and splits (covered by the hash)", async () => {
    const nf = F1_FEATURES.length;
    const zeros = Array.from({ length: nf }, () => 0);
    const logistic = {
      median: zeros,
      mean: zeros,
      scale: zeros.map(() => 1),
      coef: zeros.map((_, i) => (i === 0 ? 1 : 0)),
      missing: [0],
      missing_coef: [2],
      intercept: -1,
    };
    const head = { kind: "logistic", logistic, calibration: { kind: "isotonic", x: [0.1, 0.9], y: [0.2, 0.8] } };
    const body = m0Body({
      kind: "logistic",
      features: [...F1_FEATURES],
      heads: { "24": head, "72": head, "168": { kind: "baseline_a" } },
      splits: { T_a: 1, T_cut: 2, T_end: 3 },
      lgd_p90: { by_cohort: { "pumpswap|SOL": 0.99 }, default: 0.97 },
      loss_head: 72,
    });
    delete body.rates;
    await expect(loadModel(await withHash(body))).rejects.toThrow(ModelError);
    const withA = { ...body, baseline_a: { rates: { "24": c(0.3), "72": c(0.3), "168": c(0.3) } } };
    const m = await loadModel(await withHash(withA));
    expect(m.kind).toBe("logistic");
    expect(lossHeadOf(m)).toBe(72);
    expect(lossHeadOf(await loadModel(await withHash(m0Body())))).toBe(24);
    await expect(loadModel(await withHash({ ...withA, loss_head: 48 }))).rejects.toThrow(ModelError);
    const noSplits: Record<string, unknown> = { ...withA };
    delete noSplits.splits;
    await expect(loadModel(await withHash(noSplits))).rejects.toThrow(ModelError);
    const x = zeros.map(() => Number.NaN);
    // NaN → median 0, indicator 1: z = −1 + 2 = 1; sigmoid(1) ≈ 0.731 → isotonic 0.2 + (0.731 − 0.1)·0.75.
    const r = predictHead(m, { h: 24, dex: "pumpswap", quote: "SOL", offsetH: 1, features: x });
    expect(r.p).toBeCloseTo(0.2 + (1 / (1 + Math.exp(-1)) - 0.1) * 0.75, 12);
    expect(r).toMatchObject({ pA: 0.3, cell: null, lgdP90: 0.99 });
    expect(r.pB).toBe(r.p);
    const a = predictHead(m, { h: 168, dex: "pumpswap", quote: "SOL", offsetH: 1, features: x });
    expect(a).toMatchObject({ p: 0.3, pA: 0.3, pB: null, cell: "168" });
    expect(() => predictHead(m, { h: 24, dex: "pumpswap", quote: "SOL", offsetH: 1, features: [] })).toThrow(
      ModelError,
    );
  });
});

describe("baseline A lookup (protocol §6 fallbacks)", () => {
  const rates = { "24": c(0.4), "24|pumpswap": c(0.5), "24|pumpswap|1": c(0.6), "24|pumpswap|6": c(0.9, 29) };
  it("uses cell, then head×dex, then head; skips cells with n < 30", () => {
    expect(rateFor(rates, 24, "pumpswap", 1)).toEqual({ p: 0.6, cell: "24|pumpswap|1" });
    expect(rateFor(rates, 24, "pumpswap", 6)).toEqual({ p: 0.5, cell: "24|pumpswap" }); // n = 29 falls back
    expect(rateFor(rates, 24, "pumpswap", 24)).toEqual({ p: 0.5, cell: "24|pumpswap" });
    expect(rateFor(rates, 24, "meteora-damm-v2", 1)).toEqual({ p: 0.4, cell: "24" });
    expect(rateFor({ ...rates, "24|pumpswap": c(0.5, 3) }, 24, "pumpswap", 6)).toEqual({ p: 0.4, cell: "24" });
    expect(() => rateFor(rates, 72, "pumpswap", 1)).toThrow(ModelError);
  });

  it("clips p, sets p_a = p and p_b = null, el_frac = p·LGD + (1 − p)·Ls", async () => {
    const model = await loadModel(await withHash(m0Body({ rates: { "24": c(1), "72": c(0), "168": c(0.5) } })));
    const hi = predictHead(model, { h: 24, dex: "pumpswap", quote: "SOL", offsetH: 1, features: [] });
    expect(hi).toMatchObject({ p: 0.999, pA: 0.999, pB: null, lgd: 0.9, lgdP90: null });
    expect(hi.elFrac).toBeCloseTo(0.999 * 0.9 + 0.001 * 0.1, 12);
    const lo = predictHead(model, { h: 72, dex: "meteora-damm-v2", quote: "SOL", offsetH: 1, features: [] });
    expect(lo.p).toBe(0.001);
    expect(lo.lgd).toBe(0.8);
  });

  it("el_frac lies between Ls and LGD (property)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        async (p, lgd, ls) => {
          const model = await loadModel(
            await withHash(
              m0Body({
                rates: { "24": c(p), "72": c(p), "168": c(p) },
                lgd: { by_cohort: {}, default: lgd },
                survivor_loss: { by_cohort: {}, default: ls },
              }),
            ),
          );
          const r = predictHead(model, { h: 168, dex: "pumpswap", quote: "SOL", offsetH: 6, features: [] });
          expect(r.p).toBeGreaterThanOrEqual(0.001);
          expect(r.p).toBeLessThanOrEqual(0.999);
          expect(r.elFrac).toBeGreaterThanOrEqual(Math.min(lgd, ls) - 1e-12);
          expect(r.elFrac).toBeLessThanOrEqual(Math.max(lgd, ls) + 1e-12);
        },
      ),
      { numRuns: 50 },
    );
  });
});
describe("LightGBM tree evaluation", () => {
  const split = (missing_type: "None" | "NaN" | "Zero", default_left: boolean) => ({
    split_feature: 0,
    threshold: 0.5,
    decision_type: "<=" as const,
    default_left,
    missing_type,
    left_child: { leaf_value: -1 },
    right_child: { leaf_value: 1 },
  });
  const dump = (mt: "None" | "NaN" | "Zero", dl: boolean): LgbDump => ({
    version: "v4",
    objective: "binary sigmoid:1",
    num_tree_per_iteration: 1,
    max_feature_idx: 0,
    feature_names: ["a"],
    monotone_constraints: [0],
    tree_info: [
      { tree_index: 0, num_leaves: 2, shrinkage: 1, tree_structure: split(mt, dl) },
      { tree_index: 1, num_leaves: 1, shrinkage: 1, tree_structure: { leaf_value: 0.25 } },
    ],
  });

  it("numerical <= splits; threshold goes left; leaves summed", () => {
    expect(lightgbmRaw(dump("None", false), [0.5])).toBe(-0.75);
    expect(lightgbmRaw(dump("None", false), [0.5000001])).toBe(1.25);
  });

  it("missing_type None: NaN is read as 0 (default_left ignored)", () => {
    expect(lightgbmRaw(dump("None", false), [Number.NaN])).toBe(-0.75);
  });

  it("missing_type NaN: NaN follows default_left; 0 is a number", () => {
    expect(lightgbmRaw(dump("NaN", false), [Number.NaN])).toBe(1.25);
    expect(lightgbmRaw(dump("NaN", true), [Number.NaN])).toBe(-0.75);
    expect(lightgbmRaw(dump("NaN", false), [0])).toBe(-0.75);
  });

  it("missing_type Zero: |x| ≤ 1e-35f and NaN follow default_left", () => {
    for (const x of [0, LGB_ZERO_THRESHOLD, -LGB_ZERO_THRESHOLD, Number.NaN])
      expect(lightgbmRaw(dump("Zero", false), [x])).toBe(1.25);
    expect(lightgbmRaw(dump("Zero", false), [1e-30])).toBe(-0.75);
  });
});

describe("isotonic map", () => {
  const c = { kind: "isotonic" as const, x: [0.1, 0.2, 0.6], y: [0.05, 0.3, 0.3] };
  it("clips to the end knots and interpolates linearly", () => {
    expect(isotonic(c, 0)).toBe(0.05);
    expect(isotonic(c, 0.9)).toBe(0.3);
    expect(isotonic(c, 0.15)).toBeCloseTo(0.175, 15);
    expect(isotonic(c, 0.2)).toBe(0.3);
    expect(isotonic({ kind: "isotonic", x: [0.4], y: [0.7] }, 0.1)).toBe(0.7);
  });

  it("is non-decreasing and stays within [y0, yn] (property)", () => {
    fc.assert(
      fc.property(fc.double({ min: -1, max: 2, noNaN: true }), fc.double({ min: -1, max: 2, noNaN: true }), (a, b) => {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        expect(isotonic(c, lo)).toBeLessThanOrEqual(isotonic(c, hi));
        expect(isotonic(c, lo)).toBeGreaterThanOrEqual(0.05);
        expect(isotonic(c, hi)).toBeLessThanOrEqual(0.3);
      }),
    );
  });
});

describe("baseline A of M1 as a rates model (ADR 012 §3)", () => {
  const read = (f: string) =>
    JSON.parse(readFileSync(new URL(`../../../docs/decisions/data/${f}/model.json`, import.meta.url), "utf8"));

  it("predicts M1's own p_a and keeps its losses, the 90th percentile included", async () => {
    const m1 = await loadModel(read("m1"));
    const a = await loadModel(read("m1-a"));
    for (const h of [24, 72, 168] as const)
      for (const dex of ["pumpswap", "meteora-damm-v2"])
        for (const offsetH of [1, 6, 24, 72]) {
          const x = { h, dex, quote: "SOL", offsetH };
          const want = predictHead(m1, { ...x, features: m1.features.map(() => 0) });
          const got = predictHead(a, { ...x, features: [] });
          expect([got.p, got.pA, got.pB]).toEqual([want.pA, want.pA, null]);
          expect([got.lgd, got.lgdP90, got.survivorLoss]).toEqual([want.lgd, want.lgdP90, want.survivorLoss]);
        }
  });
});
