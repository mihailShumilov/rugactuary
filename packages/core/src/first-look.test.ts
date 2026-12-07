import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  assessFirstLook,
  BASE_RATE_MIN_N,
  baseRateOf,
  decisionPoints,
  type FirstLookPool,
  FirstLookResponse,
  FirstLookSnapshot,
  formatAge,
  primaryPool,
} from "./first-look";
import { USDC_MINT, WSOL_MINT } from "./scope";

const MINT = "9D45aLoVt6eVoRq7119kKp28Msg7AQh8E7T7VRZJpump";
const T = 1_796_284_800; // 2026-12-03 08:00 UTC

const pool = (over: Partial<FirstLookPool> = {}): FirstLookPool => ({
  address: "2RYivmd6dVWV446RGksBMFWX4CJgonkUWeZd5s3k1nFc",
  dex: "pumpswap",
  quote_mint: WSOL_MINT,
  quote_symbol: "SOL",
  created_at: T - 20 * 60,
  reserve_usd: 41_000,
  price_usd: 0.00042,
  tx_h1: 180,
  tx_h6: 180,
  vol_h1_usd: 52_000,
  vol_h6_usd: 52_000,
  ...over,
});
const status = (a: ReturnType<typeof assessFirstLook>, item: string) => a.checks.find((c) => c.item === item)?.status;

describe("assessFirstLook", () => {
  it("a 20-minute-old PumpSwap pool that passes so far is on track for hour 1", () => {
    const a = assessFirstLook(pool(), MINT, T);
    expect(a.age_s).toBe(1200);
    expect(a.next_point).toEqual({ offset_h: 1, at: T - 1200 + 3600 });
    expect(a.first_point_at).toBe(T + 2400);
    expect(status(a, "age")).toBe("pending");
    expect(status(a, "dex")).toBe("pass");
    expect(status(a, "activity")).toBe("pass");
    expect(a.verdict).toBe("on_track");
    expect(a.verdict_text).toContain("08:40 UTC (hour 1)");
    // checklist items follow the protocol order
    expect(a.checks.map((c) => c.item)).toEqual(["dex", "quote", "age", "activity", "reserve", "major", "price"]);
  });

  it("the activity item is always marked approximate and says 'about'", () => {
    const c = assessFirstLook(pool({ tx_h6: 7 }), MINT, T).checks.find((x) => x.item === "activity");
    expect(c?.approx).toBe(true);
    expect(c?.status).toBe("pending"); // still under 1 h: the counter can fill up
    expect(c?.detail).toMatch(/^about 7 trades/);
    const later = assessFirstLook(pool({ tx_h6: 7, created_at: T - 3 * 3600 }), MINT, T);
    expect(status(later, "activity")).toBe("fail");
    expect(later.verdict).toBe("not_yet");
    expect(later.next_point?.offset_h).toBe(6);
  });

  it("a pump.fun bonding-curve pool is out of DEX scope with an honest line", () => {
    const a = assessFirstLook(pool({ dex: "pump-fun", reserve_usd: 8_000 }), MINT, T);
    expect(status(a, "dex")).toBe("fail");
    expect(a.verdict).toBe("out_of_scope");
    expect(a.verdict_text).toContain("we only forecast PumpSwap and Meteora DAMM v2 pools");
  });

  it("low reserve is 'not yet', unknown quote and missing counters are unknown, majors are out", () => {
    expect(assessFirstLook(pool({ reserve_usd: 9_000 }), MINT, T).verdict).toBe("not_yet");
    const q = assessFirstLook(pool({ quote_mint: null, quote_symbol: "TSLAx", tx_h6: null }), MINT, T);
    expect(status(q, "quote")).toBe("unknown");
    expect(status(q, "activity")).toBe("unknown");
    expect(q.verdict).toBe("on_track");
    expect(status(assessFirstLook(pool({ quote_mint: USDC_MINT }), MINT, T), "quote")).toBe("pass");
    const major = assessFirstLook(pool(), "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", T);
    expect(major.verdict).toBe("out_of_scope");
  });

  it("past the 72 h point there is no next decision point", () => {
    const a = assessFirstLook(pool({ created_at: T - 80 * 3600 }), MINT, T);
    expect(a.next_point).toBeNull();
    expect(a.verdict).toBe("out_of_scope");
    expect(status(a, "age")).toBe("pass");
    expect(status(assessFirstLook(pool({ created_at: T - 200 * 3600 }), MINT, T), "age")).toBe("fail");
  });

  it("property: next point is the first one after now, age is never negative", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 100 * 3600 }), fc.integer({ min: -600, max: 0 }), (age, skew) => {
        const now = T;
        const created = now - age - skew; // skew < 0 → created slightly in the future (clock drift)
        const a = assessFirstLook(pool({ created_at: Math.max(0, created) }), MINT, now);
        expect(a.age_s).toBeGreaterThanOrEqual(0);
        const pts = decisionPoints(Math.max(0, created));
        const expected = pts.find((p) => p.at > now) ?? null;
        expect(a.next_point).toEqual(expected);
        if (a.next_point) expect(a.next_point.at).toBeGreaterThan(now);
      }),
    );
  });
});

describe("primaryPool", () => {
  it("prefers the first pool on a scope DEX, else the top pool", () => {
    const r = primaryPool([{ dex: "raydium" }, { dex: "meteora-damm-v2" }, { dex: "pumpswap" }]);
    expect(r?.pool.dex).toBe("meteora-damm-v2");
    expect(r?.others.map((p) => p.dex)).toEqual(["raydium", "pumpswap"]);
    expect(primaryPool([{ dex: "pump-fun" }])?.pool.dex).toBe("pump-fun");
    expect(primaryPool([])).toBeNull();
  });
});

describe("baseRateOf", () => {
  it("hides the rate below the minimum n and labels it as ours", () => {
    expect(baseRateOf({ n: 12, dead: 5 }).rate).toBeNull();
    const r = baseRateOf({ n: 40, dead: 10 });
    expect(r.rate).toBe(0.25);
    expect(r.label).toBe("Rug Actuary estimate");
    expect(r.note).toContain("not a forecast for this token");
  });

  it("property: 0 ≤ dead ≤ n and the rate is in [0, 1]", () => {
    fc.assert(
      fc.property(fc.integer({ min: -5, max: 5000 }), fc.integer({ min: -5, max: 6000 }), (n, dead) => {
        const r = baseRateOf({ n, dead });
        expect(r.dead).toBeLessThanOrEqual(r.n);
        expect(r.dead).toBeGreaterThanOrEqual(0);
        if (r.rate !== null) {
          expect(r.n).toBeGreaterThanOrEqual(BASE_RATE_MIN_N);
          expect(r.rate).toBeGreaterThanOrEqual(0);
          expect(r.rate).toBeLessThanOrEqual(1);
        }
      }),
    );
  });
});

describe("schemas", () => {
  it("engine snapshot and response round-trip", () => {
    expect(FirstLookSnapshot.safeParse({ ok: true, fetched_at: T, pools: [pool()] }).success).toBe(true);
    expect(FirstLookSnapshot.safeParse({ ok: true, fetched_at: T, pools: [] }).success).toBe(false);
    expect(FirstLookSnapshot.safeParse({ ok: false, reason: "not_found" }).success).toBe(true);
    const body = {
      mint: MINT,
      generated_at: T,
      mode: "live",
      synthetic: false,
      committed: false,
      fetched_at: T,
      pool: pool(),
      other_pools: [],
      assessment: assessFirstLook(pool(), MINT, T),
      base_rate: baseRateOf({ n: 3, dead: 1 }),
      note: "first look: live pool facts and our scope rules, not a forecast. not committed on Solana, not in the track record.",
      attribution: "Data provided by CoinGecko · On-chain data provided by GeckoTerminal",
    };
    expect(FirstLookResponse.safeParse(body).success).toBe(true);
    expect(FirstLookResponse.safeParse({ ...body, committed: true }).success).toBe(false);
  });

  it("formats ages", () => {
    expect(formatAge(42)).toBe("42 s");
    expect(formatAge(20 * 60)).toBe("20 min");
    expect(formatAge(3 * 3600 + 5 * 60)).toBe("3 h 05 min");
    expect(formatAge(50 * 3600)).toBe("2 d 2 h");
  });
});
