import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { computeModelHash, loadModel, ModelError, predictHead, rateFor } from "./model";

async function m0(over: Record<string, unknown> = {}) {
  const body: Record<string, unknown> = {
    format: "rug-actuary-model/v1",
    model_id: "M0",
    kind: "rates",
    feature_version: "F1",
    label_version: "L1",
    features: [],
    rates: { "24": 0.4, "24|pumpswap": 0.5, "24|pumpswap|1": 0.6, "72": 0.55, "168": 0.55 },
    lgd: { by_cohort: { "pumpswap|SOL": 0.9 }, default: 0.8 },
    survivor_loss: { by_cohort: {}, default: 0.1 },
    ...over,
  };
  return { ...body, model_hash: await computeModelHash(body) } as Record<string, unknown> & { model_hash: string };
}

describe("model.json", () => {
  it("hash = sha256(JCS without model_hash) and loads", async () => {
    const json = await m0();
    const model = await loadModel(json, json.model_hash);
    expect(model.kind).toBe("rates");
    // key order does not matter (JCS)
    const reordered = Object.fromEntries(Object.entries(json).reverse());
    expect(await computeModelHash(reordered)).toBe(json.model_hash);
  });

  it("refuses a tampered model or a different MODEL_HASH", async () => {
    const json = await m0();
    await expect(loadModel({ ...json, rates: { ...(json.rates as object), "24": 0.41 } })).rejects.toThrow(ModelError);
    await expect(loadModel(json, "0".repeat(64))).rejects.toThrow(ModelError);
  });

  it("requires a per-head fallback rate", async () => {
    await expect(loadModel(await m0({ rates: { "24": 0.1, "72": 0.1 } }))).rejects.toThrow(/168/);
  });
});

describe("baseline A lookup (protocol §6 fallbacks)", () => {
  const rates = { "24": 0.4, "24|pumpswap": 0.5, "24|pumpswap|1": 0.6 };
  it("uses cell, then head×dex, then head", () => {
    expect(rateFor(rates, 24, "pumpswap", 1)).toEqual({ p: 0.6, cell: "24|pumpswap|1" });
    expect(rateFor(rates, 24, "pumpswap", 6)).toEqual({ p: 0.5, cell: "24|pumpswap" });
    expect(rateFor(rates, 24, "meteora-damm-v2", 1)).toEqual({ p: 0.4, cell: "24" });
    expect(() => rateFor(rates, 72, "pumpswap", 1)).toThrow(ModelError);
  });

  it("clips p and computes el_frac = p·LGD + (1 − p)·Ls", async () => {
    const model = await loadModel(await m0({ rates: { "24": 1, "72": 0, "168": 0.5 } }));
    const hi = predictHead(model, { h: 24, dex: "pumpswap", quote: "SOL", offsetH: 1, features: [] });
    expect(hi.p).toBe(0.999);
    expect(hi.lgd).toBe(0.9);
    expect(hi.elFrac).toBeCloseTo(0.999 * 0.9 + 0.001 * 0.1, 12);
    const lo = predictHead(model, { h: 72, dex: "meteora-damm-v2", quote: "SOL", offsetH: 1, features: [] });
    expect(lo.p).toBe(0.001);
    expect(lo.lgd).toBe(0.8);
  });

  it("el_frac lies between Ls and LGD (property)", async () => {
    const base = await m0();
    await fc.assert(
      fc.asyncProperty(
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        async (p, lgd, ls) => {
          const { model_hash: _h, ...body } = base;
          const raw = {
            ...body,
            rates: { "24": p, "72": p, "168": p },
            lgd: { by_cohort: {}, default: lgd },
            survivor_loss: { by_cohort: {}, default: ls },
          };
          const model = await loadModel({ ...raw, model_hash: await computeModelHash(raw) });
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
