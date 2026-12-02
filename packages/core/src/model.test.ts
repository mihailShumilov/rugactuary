import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { computeModelHash, loadModel, ModelError, predictHead, rateFor } from "./model";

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

  it("a non-rates model must embed baseline_a (covered by the hash)", async () => {
    const logistic = { mean: [], scale: [], coef: [], intercept: 0 };
    const body = m0Body({ kind: "logistic", logistic, rates: undefined });
    delete body.rates;
    await expect(loadModel(await withHash(body))).rejects.toThrow(ModelError);
    const withA = { ...body, baseline_a: { rates: { "24": c(0.3), "72": c(0.3), "168": c(0.3) } } };
    const m = await loadModel(await withHash(withA));
    expect(m.kind).toBe("logistic");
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
    expect(hi).toMatchObject({ p: 0.999, pA: 0.999, pB: null, lgd: 0.9 });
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
