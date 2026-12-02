import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  computeFeatures,
  F1_FEATURES,
  type FeatureInput,
  featuresCanonicalJson,
  featuresSha256,
  priceT0,
  realizedVol1h,
  type Trade,
  tokenSignalsOf,
  tradeBasePriceUsd,
  tradesLast6h,
} from "./features";
import { sha256Hex } from "./hash";

const B = "BaseMint111111111111111111111111111111111pump";
const Q = "So11111111111111111111111111111111111111112";
const DEV = "Dev1111111111111111111111111111111111111111";
const C = 1_796_256_000; // 2026-12-03T00:00:00Z (Thursday)
const H = 3600;

let n = 0;
function trade(o: {
  ts: number;
  kind: "buy" | "sell";
  who: string;
  usd: number;
  price: number;
  anom?: boolean;
}): Trade {
  n++;
  const buy = o.kind === "buy";
  return {
    id: `solana_${o.ts}_${n}`,
    ts: o.ts,
    blockNumber: o.ts,
    kind: o.kind,
    trader: o.who,
    fromToken: buy ? Q : B,
    toToken: buy ? B : Q,
    priceFromUsd: buy ? 100 : o.price,
    priceToUsd: buy ? o.price : 100,
    volumeUsd: o.usd,
    anomalous: o.anom ?? false,
  };
}

const t0 = C + 6 * H;
const trades: Trade[] = [
  trade({ ts: C + 60, kind: "buy", who: "A", usd: 100, price: 1.0 }),
  trade({ ts: C + 120, kind: "buy", who: DEV, usd: 50, price: 1.2 }),
  trade({ ts: C + 1800, kind: "sell", who: "A", usd: 30, price: 1.5, anom: true }),
  trade({ ts: C + 3 * H, kind: "buy", who: "E", usd: 200, price: 2.0 }),
  trade({ ts: C + 5.5 * H, kind: "sell", who: DEV, usd: 40, price: 1.0 }),
  trade({ ts: t0, kind: "buy", who: "F", usd: 10, price: 0.8 }),
  trade({ ts: t0 + H, kind: "buy", who: "G", usd: 1e9, price: 100 }), // after t0: must be ignored
];

const base: FeatureInput = {
  t0,
  offsetH: 6,
  createdAt: C,
  dex: "pumpswap",
  quote: "SOL",
  tokenSignals: { gtCategoryPumpfun: 1, launchpadDetailsPresent: 1 },
  baseMint: B,
  developer: DEV,
  reserveT0: 50_000,
  trades,
  liquidityEvents: [
    { ts: C + 600, kind: "remove", volumeUsd: 5000 },
    { ts: C + 700, kind: "add", volumeUsd: 1000 },
    { ts: t0, kind: "remove", volumeUsd: 9999 }, // not before t0
    { ts: t0 + 10, kind: "remove", volumeUsd: 9999 },
  ],
  liquidityComplete: true,
  snapshots: [
    { ts: C + H + 30, offsetH: 1, reserveUsd: 40_000 },
    { ts: t0, offsetH: 6, reserveUsd: 50_000 },
    { ts: C + 24 * H, offsetH: 24, reserveUsd: 1e6 }, // after t0
  ],
};

const r6 = (x: number) => Math.round(x * 1e6) / 1e6;

describe("F1 features (hand-computed fixture)", () => {
  const f = computeFeatures(base).byName;

  it("has the declared order and length", () => {
    expect(computeFeatures(base).names).toEqual(F1_FEATURES);
    expect(computeFeatures(base).values).toHaveLength(F1_FEATURES.length);
  });

  it("context", () => {
    expect(f.age_h).toBe(6);
    expect([f.offset_bucket_1, f.offset_bucket_6, f.offset_bucket_24, f.offset_bucket_72]).toEqual([0, 1, 0, 0]);
    expect([f.dex_pumpswap, f.dex_damm_v2]).toEqual([1, 0]);
    expect([f.quote_sol, f.quote_usdc, f.quote_stock]).toEqual([1, 0, 0]);
    expect([f.gt_category_pumpfun, f.launchpad_details_present]).toEqual([1, 1]);
    const none = computeFeatures({ ...base, tokenSignals: null }).byName;
    expect(Number.isNaN(none.gt_category_pumpfun) && Number.isNaN(none.launchpad_details_present)).toBe(true);
    // t0 = 06:00 UTC on a Thursday
    expect(f.hour_utc_sin).toBe(r6(Math.sin((2 * Math.PI * 6) / 24)));
    expect(f.hour_utc_cos).toBe(r6(Math.cos((2 * Math.PI * 6) / 24)));
    expect(f.is_weekend).toBe(0);
  });

  it("liquidity", () => {
    expect(f.reserve_t0_log).toBe(r6(Math.log10(50_001)));
    expect(f.reserve_growth).toBe(1.25);
    expect(f.lp_removed_usd_frac).toBe(0.1); // 5000 / max(40k, 50k)
    expect(f.lp_events_n).toBe(2);
  });

  it("flow", () => {
    expect(f.vol_first_1h_log).toBe(r6(Math.log10(181))); // 100 + 50 + 30 (anomalous counts)
    expect(f.vol_last_1h_log).toBe(r6(Math.log10(51))); // (t0−1h, t0]: 40 + 10
    expect(f.vol_last_6h_log).toBe(r6(Math.log10(431)));
    expect(f.trades_last_1h).toBe(2);
    expect(f.trades_last_6h).toBe(6);
    expect(f.buy_sell_ratio_6h).toBe(r6(460 / 170));
    expect(f.net_flow_6h_frac).toBe(r6(290 / 50_000));
    expect(f.anomalous_frac).toBe(r6(1 / 6));
  });

  it("participants", () => {
    expect(f.uniq_traders_first_1h).toBe(2);
    expect(f.uniq_traders_6h).toBe(4);
    expect(f.top5_buyer_share).toBe(1);
    expect(f.new_buyer_rate_6h).toBe(r6(4 / 6));
  });

  it("developer", () => {
    expect(f.dev_sold_frac).toBe(0.8);
    expect(f.dev_sell_usd_log).toBe(r6(Math.log10(41)));
    expect(f.dev_sells_n).toBe(1);
    expect(f.dev_first_sell_h).toBe(5.5);
  });

  it("price path uses non-anomalous trades only", () => {
    expect(f.ret_since_open).toBe(-0.2); // 0.8 / 1.0 − 1
    expect(f.max_drawdown).toBe(0.6); // peak 2.0 → 0.8 (the anomalous 1.5 is ignored)
    expect(Number.isNaN(f.vol_realized_1h)).toBe(true); // 2 priced trades in the last hour < 5
    expect(f.minutes_since_last_trade).toBe(0);
    expect(priceT0(trades, B, t0)).toBe(0.8);
  });

  it("developer NaN rules", () => {
    const unknown = computeFeatures({ ...base, developer: null }).byName;
    expect(Number.isNaN(unknown.dev_sold_frac)).toBe(true);
    expect(Number.isNaN(unknown.dev_sell_usd_log)).toBe(true);
    expect(Number.isNaN(unknown.dev_sells_n)).toBe(true);
    expect(Number.isNaN(unknown.dev_first_sell_h)).toBe(true);
    const noBuys = computeFeatures({ ...base, developer: "A" }).byName; // A bought 100 and sold 30 (anomalous trades count)
    expect(noBuys.dev_sold_frac).toBe(0.3);
    const silent = computeFeatures({ ...base, developer: "Nobody" }).byName;
    expect(Number.isNaN(silent.dev_sold_frac)).toBe(true);
    expect(silent.dev_sell_usd_log).toBe(0);
    expect(silent.dev_sells_n).toBe(0);
    expect(silent.dev_first_sell_h).toBe(-1);
  });

  it("reserve_growth is 1 at the 1 h point and NaN without the 1 h snapshot", () => {
    expect(computeFeatures({ ...base, offsetH: 1 }).byName.reserve_growth).toBe(1);
    expect(Number.isNaN(computeFeatures({ ...base, snapshots: [] }).byName.reserve_growth)).toBe(true);
  });

  it("empty history gives NaN, not zeros, where undefined", () => {
    const e = computeFeatures({ ...base, trades: [], liquidityEvents: [], snapshots: [], reserveT0: null }).byName;
    for (const k of [
      "reserve_t0_log",
      "lp_removed_usd_frac",
      "net_flow_6h_frac",
      "anomalous_frac",
      "top5_buyer_share",
      "ret_since_open",
      "max_drawdown",
      "minutes_since_last_trade",
    ] as const)
      expect(Number.isNaN(e[k]), k).toBe(true);
    expect(e.buy_sell_ratio_6h).toBe(1);
    expect(e.trades_last_6h).toBe(0);
  });

  it("canonical JSON maps NaN to null and hashes the bytes", async () => {
    const v = computeFeatures(base);
    const json = featuresCanonicalJson(v);
    expect(JSON.parse(json).vol_realized_1h).toBeNull();
    expect(Object.keys(JSON.parse(json))).toHaveLength(F1_FEATURES.length);
    expect(await featuresSha256(v)).toBe(await sha256Hex(json));
  });
});

describe("liquidity paging cap and duplicates", () => {
  it("lp features are NaN when event paging was capped; unknown kinds are counted", () => {
    const capped = computeFeatures({ ...base, liquidityComplete: false }).byName;
    expect(Number.isNaN(capped.lp_events_n)).toBe(true);
    expect(Number.isNaN(capped.lp_removed_usd_frac)).toBe(true);
    const other = computeFeatures({
      ...base,
      liquidityEvents: [...base.liquidityEvents, { ts: C + 5, kind: "other", volumeUsd: 1e6 }],
    }).byName;
    expect(other.lp_events_n).toBe(3);
    expect(other.lp_removed_usd_frac).toBe(0.1);
  });

  it("the first copy of a duplicated trade id wins (most recently fetched first)", () => {
    const old = trade({ ts: t0 - 10, kind: "buy", who: "Z", usd: 1, price: 5 });
    const fresh = { ...old, priceToUsd: 7 };
    expect(priceT0([fresh, old], B, t0)).toBe(7);
  });
});

describe("price helpers", () => {
  it("takes the base leg price", () => {
    const b = trade({ ts: 1, kind: "buy", who: "x", usd: 1, price: 3 });
    const s = trade({ ts: 1, kind: "sell", who: "x", usd: 1, price: 4 });
    expect(tradeBasePriceUsd(b, B)).toBe(3);
    expect(tradeBasePriceUsd(s, B)).toBe(4);
    expect(tradeBasePriceUsd(b, "Other")).toBeNull();
  });

  it("price_t0 is null when every trade is anomalous", () => {
    expect(priceT0([trade({ ts: 1, kind: "buy", who: "x", usd: 1, price: 3, anom: true })], B, 10)).toBeNull();
  });

  it("counts trades in (t0 − 6 h, t0]", () => {
    const ts = [t0 - 6 * H, t0 - 6 * H + 1, t0, t0 + 1];
    expect(
      tradesLast6h(
        ts.map((x) => trade({ ts: x, kind: "buy", who: "x", usd: 1, price: 1 })),
        t0,
      ),
    ).toBe(2);
  });

  it("realized vol over 1-minute last prices with carry-forward", () => {
    const start = t0 - H;
    const priced = [1, 2, 1, 2, 1].map((price, k) => ({ ts: start + 30 + 60 * k, price }));
    // 59 returns: ln2, −ln2, ln2, −ln2, then 55 zeros (carried) → mean 0, var = 4 ln²2 / 58
    expect(realizedVol1h(priced, t0)).toBeCloseTo((2 * Math.LN2) / Math.sqrt(58), 12);
    expect(Number.isNaN(realizedVol1h(priced.slice(0, 4), t0))).toBe(true);
  });
});

describe("look-ahead safety (property)", () => {
  const arbTrade = (lo: number, hi: number) =>
    fc.record({
      ts: fc.integer({ min: lo, max: hi }),
      kind: fc.constantFrom("buy" as const, "sell" as const),
      who: fc.constantFrom("A", "B", "C", DEV, "E", "F", "G"),
      usd: fc.double({ min: 0, max: 1e5, noNaN: true }),
      price: fc.double({ min: 1e-9, max: 10, noNaN: true }),
      anom: fc.boolean(),
    });

  it("adding trades, events or snapshots after t0 never changes the vector", () => {
    fc.assert(
      fc.property(
        fc.array(arbTrade(C, t0), { maxLength: 60 }),
        fc.array(arbTrade(t0 + 1, t0 + 48 * H), { minLength: 1, maxLength: 30 }),
        fc.array(fc.integer({ min: t0, max: t0 + 48 * H }), { maxLength: 5 }),
        (past, future, futureTs) => {
          const p = past.map(trade);
          const f = future.map(trade);
          const x: FeatureInput = { ...base, trades: p, liquidityEvents: [], snapshots: base.snapshots.slice(0, 2) };
          const y: FeatureInput = {
            ...x,
            trades: [...f, ...p],
            liquidityEvents: futureTs.map((ts) => ({ ts, kind: "remove" as const, volumeUsd: 1e6 })),
            snapshots: [...x.snapshots, ...futureTs.map((ts) => ({ ts: ts + 1, offsetH: 24, reserveUsd: 1e9 }))],
          };
          expect(featuresCanonicalJson(computeFeatures(y))).toBe(featuresCanonicalJson(computeFeatures(x)));
        },
      ),
      { numRuns: 200 },
    );
  });

  it("is invariant to input order and duplicated trades", () => {
    fc.assert(
      fc.property(fc.array(arbTrade(C, t0), { minLength: 1, maxLength: 40 }), (arr) => {
        const p = arr.map(trade);
        const x = computeFeatures({ ...base, trades: p });
        const y = computeFeatures({ ...base, trades: [...p].reverse().concat(p.slice(0, 3)) });
        expect(featuresCanonicalJson(y)).toBe(featuresCanonicalJson(x));
      }),
      { numRuns: 100 },
    );
  });

  it("bounded features stay in range", () => {
    fc.assert(
      fc.property(fc.array(arbTrade(C, t0), { minLength: 1, maxLength: 60 }), (arr) => {
        const v = computeFeatures({ ...base, trades: arr.map(trade) }).byName;
        for (const k of ["anomalous_frac", "top5_buyer_share", "max_drawdown"] as const)
          if (!Number.isNaN(v[k])) {
            expect(v[k]).toBeGreaterThanOrEqual(0);
            expect(v[k]).toBeLessThanOrEqual(1);
          }
        expect(v.buy_sell_ratio_6h).toBeGreaterThan(0);
        if (!Number.isNaN(v.vol_realized_1h)) expect(v.vol_realized_1h).toBeGreaterThanOrEqual(0);
      }),
      { numRuns: 100 },
    );
  });
});

describe("tokenSignalsOf", () => {
  it("reads the literal tokenInfo fields", () => {
    expect(tokenSignalsOf(["pump-fun", "meme"], { completed: true })).toEqual({
      gtCategoryPumpfun: 1,
      launchpadDetailsPresent: 1,
    });
    expect(tokenSignalsOf(["Pump Fun"], null)).toEqual({ gtCategoryPumpfun: 0, launchpadDetailsPresent: 0 });
    expect(tokenSignalsOf(undefined, undefined)).toEqual({ gtCategoryPumpfun: 0, launchpadDetailsPresent: 0 });
  });
});
