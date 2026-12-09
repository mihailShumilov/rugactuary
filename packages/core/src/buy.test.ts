import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  BUY_P_DEATH_BLOCK,
  BuyBuildRequest,
  type BuyQuote,
  blinkButtonLabel,
  buyConfirmMessage,
  buySummary,
  capAmount,
  decideBuy,
  isTooRisky,
  lamportsToUsd,
  MARKET_DRIFT_MIN_RATIO,
  marketDrift,
  tooRiskyMessage,
  usdToLamports,
} from "./buy";
import { constantProductSlippage, expectedLoss, MAX_ESTIMATE_AGE_S, tailLoss } from "./sizing";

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
  market: { reserveT0Usd: 120_000, priceT0Usd: 0.01, fee: 0.0025, feeAssumed: false },
  sizingBlock: null,
  synthetic: false,
  asOf: 1_765_000_000 + 3_600,
};

/** T only (B not set). */
const T = (n: number) => ({ maxLossUsd: n, avgLossUsd: null });

describe("decideBuy", () => {
  it("returns S*, EL and Tail with Tail ≤ T and Tail ≥ EL", () => {
    const d = decideBuy(base, T(50));
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect(d.sStar).toBeGreaterThan(0);
    expect(d.sStar).toBeLessThanOrEqual(50);
    expect(d.tail).toBeLessThanOrEqual(50);
    expect(d.tail).toBeGreaterThanOrEqual(d.el);
    expect(d).toMatchObject({ binding: "tail", maxLossUsd: 50, avgLossUsd: null });
    expect(buySummary(d)).toMatch(
      /P\(dead at hour 72\) 40% · max size for \$50 max loss if it dies: \$[\d,.]+ · expected loss \$[\d.]+ · in a bad death \(90th pct\) ≈ \$[\d.]+/,
    );
    expect(blinkButtonLabel(d)).toMatch(/^\$50 max loss if it dies · ape \$[\d.]+ \(capped\)$/);
    expect(buyConfirmMessage(d, d.sStar)).toContain("for $50 max loss if it dies.");
  });

  it("with B set, EL(S*) ≤ B and the tighter limit binds", () => {
    const d = decideBuy(base, { maxLossUsd: 50, avgLossUsd: 10 });
    if (!d.ok) throw new Error("expected ok");
    expect(d.el).toBeLessThanOrEqual(10);
    expect(d.tail).toBeLessThanOrEqual(50);
    expect(d.binding).toBe("el");
    expect(buySummary(d)).toContain("$50 max loss if it dies, $10 average loss");
    expect(() => decideBuy(base, { maxLossUsd: 50, avgLossUsd: 0.5 })).toThrow();
  });

  it("refuses out-of-scope, missing, too-risky, M0 (no p90) and zero-size quotes", () => {
    expect(decideBuy({ ...base, scope: { in: false, reason: "major" } }, T(50))).toMatchObject({
      ok: false,
      code: "out_of_scope",
    });
    expect(decideBuy({ ...base, prediction: null }, T(50))).toMatchObject({ ok: false, code: "no_estimate" });
    const pred = base.prediction as NonNullable<BuyQuote["prediction"]>;
    expect(decideBuy({ ...base, prediction: { ...pred, p: BUY_P_DEATH_BLOCK } }, T(50))).toMatchObject({
      ok: false,
      code: "too_risky",
    });
    const m0 = decideBuy({ ...base, prediction: { ...pred, lgdP90: null } }, T(50));
    expect(m0).toMatchObject({ ok: false, code: "sizing_unavailable", h: 72 });
    expect(decideBuy({ ...base, sizingBlock: "No feature vector." }, T(50))).toMatchObject({
      ok: false,
      code: "sizing_unavailable",
      message: "no feature vector. Without a size cap, no buy is offered.",
    });
    if (!m0.ok) expect(m0.message).toContain("sizing available with the first trained model");

    // Since Tail(S) ≤ S and EL(S) ≤ S (compounded slippage, core sizing), a $1 position always fits ≥ $1 limits:
    // even extreme losses give S* ≥ $1 within both limits, so `no_size` is a guard rather than a reachable outcome.
    const extreme = decideBuy(
      { ...base, prediction: { ...pred, p: 0.94, lgd: 1, lgdP90: 1, survivorLoss: 0.99 } },
      { maxLossUsd: 1, avgLossUsd: 1 },
    );
    expect(extreme.ok).toBe(true);
    if (extreme.ok) {
      expect(extreme.sStar).toBeGreaterThanOrEqual(1);
      expect(extreme.tail).toBeLessThanOrEqual(1 + 1e-9);
    }
  });

  it("refuses a buy when the estimate is older than MAX_ESTIMATE_AGE_S (6 h), not the horizon", () => {
    expect(decideBuy({ ...base, asOf: 1_765_000_000 + MAX_ESTIMATE_AGE_S }, T(50)).ok).toBe(true);
    const stale = decideBuy({ ...base, asOf: 1_765_000_000 + MAX_ESTIMATE_AGE_S + 1 }, T(50));
    expect(stale).toMatchObject({ ok: false, code: "stale_estimate", p: 0.4, h: 72 });
    if (!stale.ok)
      expect(stale.message).toBe(
        "the latest Rug Actuary estimate is 6 h old (limit 6 h): the pool has moved since, so no capped buy.",
      );
  });

  it("rejects limits outside 1–1000 USD", () => {
    expect(() => decideBuy(base, T(0.5))).toThrow();
    expect(() => decideBuy(base, T(1001))).toThrow();
  });

  it("property: Tail(S*) ≤ T, EL(S*) ≤ B when set, S* non-decreasing in T and B", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0.01, max: 0.94, noNaN: true }),
        fc.integer({ min: 1, max: 999 }),
        fc.option(fc.integer({ min: 1, max: 999 }), { nil: null }),
        fc.integer({ min: 30_000, max: 2_000_000 }),
        (p, t, b, reserve) => {
          const q: BuyQuote = {
            ...base,
            prediction: { ...(base.prediction as NonNullable<BuyQuote["prediction"]>), p },
            market: { reserveT0Usd: reserve, priceT0Usd: 0.01, fee: 0.0025, feeAssumed: false },
          };
          const lo = decideBuy(q, { maxLossUsd: t, avgLossUsd: b });
          const hiT = decideBuy(q, { maxLossUsd: t + 1, avgLossUsd: b });
          const hiB = decideBuy(q, { maxLossUsd: t, avgLossUsd: b === null ? null : b + 1 });
          const s = (d: typeof lo) => (d.ok ? d.sStar : 0);
          expect(s(hiT)).toBeGreaterThanOrEqual(s(lo));
          expect(s(hiB)).toBeGreaterThanOrEqual(s(lo));
          if (lo.ok) {
            expect(lo.sStar).toBeLessThanOrEqual(t);
            expect(lo.tail).toBeLessThanOrEqual(t + 1e-9);
            if (b !== null) expect(lo.el).toBeLessThanOrEqual(b + 1e-9);
            expect(lo.tail).toBeGreaterThanOrEqual(lo.el - 1e-9);
          }
        },
      ),
    );
  });

  it("matches the core sizing functions at S*", () => {
    const d = decideBuy(base, T(25));
    if (!d.ok) throw new Error("expected ok");
    const pred = base.prediction as NonNullable<BuyQuote["prediction"]>;
    const m = base.market as NonNullable<BuyQuote["market"]>;
    const x = { ...pred, lgdP90: pred.lgdP90 as number, ...constantProductSlippage(m.reserveT0Usd, m.fee) };
    expect(d.el).toBeCloseTo(expectedLoss(x, d.sStar), 9);
    expect(d.tail).toBeCloseTo(tailLoss(x, d.sStar), 9);
    // T binds through S ≤ T here: one more cent is above T.
    expect(d.sStar + 0.02).toBeGreaterThan(25);
  });
});

describe("marketDrift", () => {
  // $30 of SOL (0.2 SOL at $150) for 100 tokens of 6 decimals → live price $0.30.
  const x = {
    priceT0Usd: 0.3,
    reserveT0Usd: 100_000,
    inLamports: 200_000_000n,
    outAmount: 100_000_000n,
    decimals: 6,
    solPriceUsd: 150,
    liveReserveUsd: null,
  };
  it("passes near price_t0 and refuses at ≤ 50% of it", () => {
    const same = marketDrift(x);
    expect(same.ok).toBe(true);
    expect(same.livePriceUsd).toBeCloseTo(0.3, 12);
    expect(marketDrift({ ...x, priceT0Usd: 0.59 }).ok).toBe(true);
    expect(marketDrift({ ...x, priceT0Usd: 0.6 })).toMatchObject({ ok: false });
    expect(marketDrift({ ...x, priceT0Usd: 1 })).toMatchObject({ ok: false, priceRatio: 0.3 });
    expect(marketDrift({ ...x, outAmount: 0n }).ok).toBe(true); // infinite live price is not a collapse
  });
  it("refuses a live reserve below 50% of reserve_t0 when one is known", () => {
    expect(marketDrift({ ...x, liveReserveUsd: 50_000 }).ok).toBe(true);
    const r = marketDrift({ ...x, liveReserveUsd: 49_999 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("reserve fell below 50%");
  });
  it("property: refused iff live price ≤ 0.5 × price_t0 (no reserve)", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 1e-9, max: 1e3, noNaN: true }),
        fc.double({ min: 0.01, max: 10, noNaN: true }),
        (p0, k) => {
          const d = marketDrift({ ...x, priceT0Usd: p0 * k });
          expect(d.ok).toBe(d.livePriceUsd / (p0 * k) > MARKET_DRIFT_MIN_RATIO);
        },
      ),
    );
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
  it("is strict and bounds both limits", () => {
    const ok = { mint: MINT, account: MINT, max_loss_usd: 25 };
    expect(BuyBuildRequest.safeParse(ok).success).toBe(true);
    expect(BuyBuildRequest.safeParse({ ...ok, avg_loss_usd: 10 }).success).toBe(true);
    expect(BuyBuildRequest.safeParse({ ...ok, x: 1 }).success).toBe(false);
    expect(BuyBuildRequest.safeParse({ ...ok, max_loss_usd: 5000 }).success).toBe(false);
    expect(BuyBuildRequest.safeParse({ ...ok, avg_loss_usd: 0.5 }).success).toBe(false);
    // JSON body: numbers only, no string coercion.
    expect(BuyBuildRequest.safeParse({ ...ok, max_loss_usd: "25" }).success).toBe(false);
    expect(BuyBuildRequest.safeParse({ ...ok, avg_loss_usd: "10" }).success).toBe(false);
    // The old field name is gone (strict), so an old client fails loudly instead of being sized differently.
    expect(BuyBuildRequest.safeParse({ mint: MINT, account: MINT, budget_usd: 25 }).success).toBe(false);
  });
});

describe("shared too-risky rule (page and Blink)", () => {
  it("blocks at and above BUY_P_DEATH_BLOCK with the same text decideBuy returns", () => {
    expect(isTooRisky(BUY_P_DEATH_BLOCK)).toBe(true);
    expect(isTooRisky(BUY_P_DEATH_BLOCK - 0.001)).toBe(false);
    expect(tooRiskyMessage(24, 1)).toBe("P(dead at hour 24) is ≥98%. At or above 95%, no buy is offered.");
  });
});
