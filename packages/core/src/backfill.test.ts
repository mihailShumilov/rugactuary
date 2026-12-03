import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  backfillFeatures,
  backfillScope,
  backfillT0,
  calibrateReserveProxy,
  candleVolume6h,
  labelBackfillRow,
  pointInTimeState,
  sampleBySeed,
} from "./backfill";
import { featuresCanonicalJson, type LiquidityEvent, type Trade } from "./features";
import { sha256Hex } from "./hash";
import type { Candle } from "./labels";

const B = "BaseMint111111111111111111111111111111111pump";
const Q = "So11111111111111111111111111111111111111112";
const DEV = "Dev1111111111111111111111111111111111111111";
const H = 3600;
const C = 1_796_256_000 + 1234; // created, not hour-aligned

let n = 0;
function trade(ts: number, kind: "buy" | "sell", who: string, usd: number, price: number, anom = false): Trade {
  n++;
  const buy = kind === "buy";
  return {
    id: `t${n}`,
    ts,
    blockNumber: ts,
    kind,
    trader: who,
    fromToken: buy ? Q : B,
    toToken: buy ? B : Q,
    priceFromUsd: buy ? 100 : price,
    priceToUsd: buy ? price : 100,
    volumeUsd: usd,
    anomalous: anom,
  };
}

describe("backfillT0", () => {
  it("is the first full hour at or after created + offset", () => {
    const t0 = backfillT0(C, 6);
    expect(t0 % H).toBe(0);
    expect(t0).toBeGreaterThanOrEqual(C + 6 * H);
    expect(t0 - (C + 6 * H)).toBeLessThan(H);
    expect(backfillT0(1_796_256_000, 1)).toBe(1_796_256_000 + H);
  });
});

describe("candleVolume6h", () => {
  it("uses only the six candles closed by t0", () => {
    const t0 = 1_796_256_000 + 10 * H;
    const candles: Candle[] = [];
    for (let k = 0; k < 14; k++) candles.push({ t: 1_796_256_000 + k * H, o: 1, h: 1, l: 1, c: 1, v: k + 1 });
    // candles k = 4..9 → volumes 5..10
    expect(candleVolume6h(candles, t0)).toBe(5 + 6 + 7 + 8 + 9 + 10);
  });
});

describe("pointInTimeState / backfillScope", () => {
  const t0 = backfillT0(C, 6);
  const trades: Trade[] = [];
  for (let i = 0; i < 25; i++)
    trades.push(trade(t0 - 5 * H + i * 60, i % 2 ? "sell" : "buy", `w${i}`, 1000, 1 + i / 100));
  trades.push(trade(t0 - 60, "buy", "x", 5000, 2, true)); // anomalous: counts as a trade, not in proxy volume / price
  trades.push(trade(t0 + 60, "buy", "late", 1e9, 99)); // after t0

  it("counts trades ≤ t0 only, proxy volume from non-anomalous trades", () => {
    const s = pointInTimeState(trades, B, t0);
    expect(s.trades6h).toBe(26);
    expect(s.vol6hUsd).toBe(25_000);
    expect(s.priceT0).toBeCloseTo(1.24);
  });

  it("replaces item 5 by the proxy, keeping protocol order", () => {
    const state = pointInTimeState(trades, B, t0);
    const base = { dex: "pumpswap", quote: "SOL" as const, baseMint: B, createdAt: C, state };
    expect(backfillScope({ ...base, minVol6hUsd: null })).toEqual({ inScope: true, reason: null });
    expect(backfillScope({ ...base, minVol6hUsd: 25_000 })).toEqual({ inScope: true, reason: null });
    expect(backfillScope({ ...base, minVol6hUsd: 25_001 })).toEqual({ inScope: false, reason: "reserve_proxy" });
    expect(backfillScope({ ...base, quote: "OTHER", minVol6hUsd: 1e12 }).reason).toBe("quote");
    const quiet = pointInTimeState(trades.slice(0, 5), B, t0);
    expect(backfillScope({ ...base, state: quiet, minVol6hUsd: 1e12 }).reason).toBe("activity");
    expect(backfillScope({ ...base, baseMint: Q, minVol6hUsd: null }).reason).toBe("major");
  });
});

describe("backfillFeatures: no look-ahead (property)", () => {
  const arbTrade = (lo: number, hi: number) =>
    fc.record({
      ts: fc.integer({ min: lo, max: hi }),
      buy: fc.boolean(),
      who: fc.constantFrom("a", "b", "c", DEV),
      usd: fc.option(fc.double({ min: 0, max: 1e5, noNaN: true }), { nil: null }),
      price: fc.double({ min: 1e-9, max: 10, noNaN: true }),
      anom: fc.boolean(),
    });
  const toTrade = (
    x: { ts: number; buy: boolean; who: string; usd: number | null; price: number; anom: boolean },
    i: number,
    tag: string,
  ): Trade => ({
    id: `${tag}${i}`,
    ts: x.ts,
    blockNumber: x.ts,
    kind: x.buy ? "buy" : "sell",
    trader: x.who,
    fromToken: x.buy ? Q : B,
    toToken: x.buy ? B : Q,
    priceFromUsd: x.buy ? 100 : x.price,
    priceToUsd: x.buy ? x.price : 100,
    volumeUsd: x.usd,
    anomalous: x.anom,
  });

  it("perturbing any trade or liquidity event after t0 never changes the vector", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(1, 6, 24, 72) as fc.Arbitrary<1 | 6 | 24 | 72>,
        fc.array(arbTrade(C - 60, C + 80 * H), { maxLength: 60 }),
        fc.array(arbTrade(C, C + 200 * H), { maxLength: 30 }),
        fc.array(
          fc.record({
            ts: fc.integer({ min: C, max: C + 200 * H }),
            kind: fc.constantFrom("add", "remove", "other") as fc.Arbitrary<"add" | "remove" | "other">,
            volumeUsd: fc.option(fc.double({ min: 0, max: 1e6, noNaN: true }), { nil: null }),
          }),
          { maxLength: 10 },
        ),
        (offset, base, extra, events) => {
          const t0 = backfillT0(C, offset);
          const before = base.map((x, i) => toTrade(x, i, "b")).filter((t) => t.ts <= t0);
          const evBefore: LiquidityEvent[] = events.filter((e) => e.ts < t0);
          const common = {
            t0,
            offsetH: offset,
            createdAt: C,
            dex: "pumpswap",
            quote: "SOL" as const,
            baseMint: B,
            developer: DEV,
            liquidityComplete: true,
          };
          const a = backfillFeatures({ ...common, trades: before, liquidityEvents: evBefore });
          const after = extra.map((x, i) => toTrade({ ...x, ts: Math.max(x.ts, t0 + 1) }, i, "x"));
          const evAfter = events.map((e) => ({ ...e, ts: Math.max(e.ts, t0) }));
          const b = backfillFeatures({
            ...common,
            trades: [...before, ...after],
            liquidityEvents: [...evBefore, ...evAfter],
          });
          expect(featuresCanonicalJson(b)).toBe(featuresCanonicalJson(a));
          // Point-in-time state (scope inputs) is unchanged too.
          expect(pointInTimeState([...before, ...after], B, t0)).toEqual(pointInTimeState(before, B, t0));
        },
      ),
      { numRuns: 150 },
    );
  });

  it("perturbing candles that close after t0 never changes the pre-screen", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(1, 6, 24, 72) as fc.Arbitrary<1 | 6 | 24 | 72>,
        fc.array(fc.double({ min: 0, max: 1e5, noNaN: true }), { minLength: 1, maxLength: 120 }),
        fc.double({ min: 0, max: 1e9, noNaN: true }),
        (offset, vols, bump) => {
          const t0 = backfillT0(C, offset);
          const first = Math.floor(C / H) * H;
          const candles: Candle[] = vols.map((v, k) => ({ t: first + k * H, o: 1, h: 1, l: 1, c: 1, v }));
          const perturbed = candles.map((c) => (c.t + H > t0 ? { ...c, v: c.v + bump, c: c.c * 2 } : c));
          expect(candleVolume6h(perturbed, t0)).toBe(candleVolume6h(candles, t0));
        },
      ),
      { numRuns: 200 },
    );
  });

  it("has no reserve, no snapshots and no tokenInfo signals", () => {
    const t0 = backfillT0(C, 6);
    const v = backfillFeatures({
      t0,
      offsetH: 6,
      createdAt: C,
      dex: "pumpswap",
      quote: "SOL",
      baseMint: B,
      developer: null,
      trades: [trade(C + 100, "buy", "a", 10, 1)],
      liquidityEvents: [],
      liquidityComplete: true,
    });
    for (const k of [
      "reserve_t0_log",
      "reserve_growth",
      "lp_removed_usd_frac",
      "net_flow_6h_frac",
      "gt_category_pumpfun",
      "launchpad_details_present",
      "dev_sold_frac",
    ] as const)
      expect(Number.isNaN(v.byName[k])).toBe(true);
  });
});

describe("labelBackfillRow", () => {
  const t0 = 1_796_256_000 + 7 * H;
  const series = (closes: number[], vols: number[]): Candle[] =>
    closes.map((c, k) => ({ t: t0 - 2 * H + k * H, o: c, h: c, l: c, c, v: vols[k] ?? 0 }));

  it("waits until e + 1 h", () => {
    const e = t0 + 24 * H;
    expect(labelBackfillRow({ h: 24, t0, priceRef: 1, candles: [], fetchedAt: e + H - 1 }).kind).toBe("pending");
  });

  it("price collapse → dead (strict L1 agrees)", () => {
    const closes = Array.from({ length: 30 }, (_, k) => (k < 10 ? 1 : 0.05));
    const l = labelBackfillRow({
      h: 24,
      t0,
      priceRef: 1,
      candles: series(
        closes,
        closes.map(() => 1000),
      ),
      fetchedAt: t0 + 40 * H,
    });
    expect(l).toMatchObject({ kind: "final", status: "dead", strictL1: "dead", outcome: { deathReason: "price" } });
  });

  it("no trades after t0 → inactive death via carry-forward", () => {
    const l = labelBackfillRow({ h: 24, t0, priceRef: 1, candles: series([1, 1], [500, 500]), fetchedAt: t0 + 40 * H });
    expect(l).toMatchObject({ kind: "final", status: "dead", outcome: { deathReason: "inactive" } });
  });

  it("alive by price and activity → alive in L1-PI, unresolvable: reserve in strict L1", () => {
    const closes = Array.from({ length: 30 }, () => 1);
    const l = labelBackfillRow({
      h: 24,
      t0,
      priceRef: 1,
      candles: series(
        closes,
        closes.map(() => 1000),
      ),
      fetchedAt: t0 + 40 * H,
    });
    expect(l).toMatchObject({ kind: "final", status: "alive", strictL1: "unresolvable:reserve" });
  });

  it("failed or empty OHLCV → unresolvable: ohlcv", () => {
    for (const candles of [null, []]) {
      const l = labelBackfillRow({ h: 72, t0, priceRef: 1, candles, fetchedAt: t0 + 100 * H });
      expect(l).toMatchObject({ kind: "final", status: "unresolvable", strictL1: "unresolvable:ohlcv" });
    }
  });
});

describe("calibrateReserveProxy", () => {
  it("takes the lower empirical quantile among reserve ≥ threshold and reports recall / false positives", () => {
    const snaps = [
      ...Array.from({ length: 100 }, (_, i) => ({ reserveUsd: 30_000, volH6: (i + 1) * 100 })),
      ...Array.from({ length: 50 }, (_, i) => ({ reserveUsd: 1_000, volH6: i * 10 })),
      { reserveUsd: null, volH6: 5 },
    ];
    const c = calibrateReserveProxy(snaps, { minReserveUsd: 25_000, quantile: 0.1, minN: 100 });
    expect(c).toMatchObject({ minVol6hUsd: 1000, nAbove: 100, nBelow: 50, recall: 0.91 });
    expect(c?.falsePositiveShare).toBe(0);
    expect(calibrateReserveProxy(snaps, { minReserveUsd: 25_000, quantile: 0.1, minN: 101 })).toBeNull();
  });
});

describe("sampleBySeed", () => {
  it("is order-independent and seed-dependent", async () => {
    const pools = Array.from({ length: 30 }, (_, i) => `pool${i}`);
    const a = await sampleBySeed(pools, "s1", 5, sha256Hex);
    const b = await sampleBySeed([...pools].reverse(), "s1", 5, sha256Hex);
    expect(a).toEqual(b);
    expect(a).toHaveLength(5);
    expect(await sampleBySeed(pools, "s2", 5, sha256Hex)).not.toEqual(a);
    expect(await sampleBySeed(pools, "s1", 100, sha256Hex)).toHaveLength(30);
  });
});
