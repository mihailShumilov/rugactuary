import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  BUY_P_DEATH_BLOCK,
  BuyBuildRequest,
  type BuyQuote,
  buySummary,
  capAmount,
  decideBuy,
  lamportsToUsd,
  usdToLamports,
} from "./buy";
import { constantProductSlippage, expectedLoss, tailLoss } from "./sizing";

const MINT = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const base: BuyQuote = {
  mint: MINT,
  symbol: "DEMO",
  pool: "9wFFyRfZBsuAha4YcuxcXLKwMxJR43S7fPfQLusDBzvT",
  scope: { in: true, reason: null },
  prediction: {
    h: 72,
    p: 0.4,
    lgd: 0.85,
    lgdP90: 0.97,
    survivorLoss: 0.1,
    t0: 1_765_000_000,
    batchId: "c-1",
    modelHash: null,
  },
  market: { reserveT0Usd: 120_000, fee: 0.0025, feeAssumed: false },
  sizingBlock: null,
  synthetic: false,
  asOf: 1_765_000_000 + 3_600,
};

describe("decideBuy", () => {
  it("returns S*, EL and Tail with EL ≤ budget and Tail ≥ EL", () => {
    const d = decideBuy(base, 50);
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect(d.sStar).toBeGreaterThan(0);
    expect(d.el).toBeLessThanOrEqual(50);
    expect(d.tail).toBeGreaterThanOrEqual(d.el);
    expect(buySummary(d)).toMatch(/P\(dead at hour 72\) 40% · max size for \$50 risk: \$[\d,.]+ · expected loss/);
  });

  it("refuses out-of-scope, missing, too-risky, M0 (no p90) and zero-size quotes", () => {
    expect(decideBuy({ ...base, scope: { in: false, reason: "major" } }, 50)).toMatchObject({
      ok: false,
      code: "out_of_scope",
    });
    expect(decideBuy({ ...base, prediction: null }, 50)).toMatchObject({ ok: false, code: "no_estimate" });
    const pred = base.prediction as NonNullable<BuyQuote["prediction"]>;
    expect(decideBuy({ ...base, prediction: { ...pred, p: BUY_P_DEATH_BLOCK } }, 50)).toMatchObject({
      ok: false,
      code: "too_risky",
    });
    const m0 = decideBuy({ ...base, prediction: { ...pred, lgdP90: null } }, 50);
    expect(m0).toMatchObject({ ok: false, code: "sizing_unavailable", h: 72 });
    expect(decideBuy({ ...base, sizingBlock: "No feature vector." }, 50)).toMatchObject({
      ok: false,
      code: "sizing_unavailable",
      message: "no feature vector. without a size cap no buy is offered.",
    });
    if (!m0.ok) expect(m0.message).toContain("sizing available with the first trained model");
    // m5: past the loss head's horizon the estimate is stale and no buy is offered.
    expect(decideBuy({ ...base, asOf: 1_765_000_000 + 72 * 3600 }, 50).ok).toBe(true);
    expect(decideBuy({ ...base, asOf: 1_765_000_000 + 72 * 3600 + 1 }, 50)).toMatchObject({
      ok: false,
      code: "stale_estimate",
    });

    // Since EL(S) ≤ S (compounded slippage, core sizing), a $1 position always fits a ≥ $1 budget: even extreme
    // losses give S* ≥ $1 with EL within the budget, so `no_size` is a guard rather than a reachable outcome here.
    const extreme = decideBuy({ ...base, prediction: { ...pred, p: 0.94, lgd: 1, lgdP90: 1, survivorLoss: 0.99 } }, 1);
    expect(extreme.ok).toBe(true);
    if (extreme.ok) {
      expect(extreme.sStar).toBeGreaterThanOrEqual(1);
      expect(extreme.el).toBeLessThanOrEqual(1 + 1e-9);
    }
  });

  it("rejects budgets outside 1–1000 USD", () => {
    expect(() => decideBuy(base, 0.5)).toThrow();
    expect(() => decideBuy(base, 1001)).toThrow();
  });

  it("property: EL(S*) ≤ B and S* is non-decreasing in B", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0.01, max: 0.94, noNaN: true }),
        fc.integer({ min: 1, max: 999 }),
        fc.integer({ min: 30_000, max: 2_000_000 }),
        (p, b, reserve) => {
          const q: BuyQuote = {
            ...base,
            prediction: { ...(base.prediction as NonNullable<BuyQuote["prediction"]>), p },
            market: { reserveT0Usd: reserve, fee: 0.0025, feeAssumed: false },
          };
          const lo = decideBuy(q, b);
          const hi = decideBuy(q, b + 1);
          const s = (d: typeof lo) => (d.ok ? d.sStar : 0);
          expect(s(hi)).toBeGreaterThanOrEqual(s(lo));
          if (lo.ok) {
            expect(lo.el).toBeLessThanOrEqual(b + 1e-9);
            expect(lo.tail).toBeGreaterThanOrEqual(lo.el - 1e-9);
          }
        },
      ),
    );
  });

  it("matches the core sizing functions at S*", () => {
    const d = decideBuy(base, 25);
    if (!d.ok) throw new Error("expected ok");
    const pred = base.prediction as NonNullable<BuyQuote["prediction"]>;
    const m = base.market as NonNullable<BuyQuote["market"]>;
    const x = { ...pred, lgdP90: pred.lgdP90 as number, ...constantProductSlippage(m.reserveT0Usd, m.fee) };
    expect(d.el).toBeCloseTo(expectedLoss(x, d.sStar), 9);
    expect(d.tail).toBeCloseTo(tailLoss(x, d.sStar), 9);
    expect(expectedLoss(x, d.sStar + 0.02)).toBeGreaterThan(25);
  });
});

describe("capAmount", () => {
  it("defaults to S* and refuses above it", () => {
    expect(capAmount(73.4)).toEqual({ ok: true, amountUsd: 73.4 });
    expect(capAmount(73.4, 50)).toEqual({ ok: true, amountUsd: 50 });
    expect(capAmount(73.4, 73.41)).toMatchObject({ ok: false, code: "above_cap" });
  });
});

describe("usdToLamports", () => {
  it("rounds down so the lamports are worth at most the amount", () => {
    expect(usdToLamports(150, 150)).toBe(1_000_000_000n);
    fc.assert(
      fc.property(
        fc.double({ min: 1, max: 25_000, noNaN: true }),
        fc.double({ min: 1, max: 2_000, noNaN: true }),
        (usd, px) => {
          const l = usdToLamports(usd, px);
          expect(lamportsToUsd(l, px)).toBeLessThanOrEqual(usd * (1 + 1e-12));
        },
      ),
    );
  });
});

describe("BuyBuildRequest", () => {
  it("is strict and bounds the budget", () => {
    expect(BuyBuildRequest.safeParse({ mint: MINT, account: MINT, budget_usd: 25 }).success).toBe(true);
    expect(BuyBuildRequest.safeParse({ mint: MINT, account: MINT, budget_usd: 25, x: 1 }).success).toBe(false);
    expect(BuyBuildRequest.safeParse({ mint: MINT, account: MINT, budget_usd: 5000 }).success).toBe(false);
  });
});
