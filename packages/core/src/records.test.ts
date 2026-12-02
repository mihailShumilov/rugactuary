import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { canonicalize } from "./jcs";
import {
  buildOutcomeRecord,
  buildPredictionRecord,
  buildPredictionRecords,
  type DecisionPointInput,
  type HeadInput,
  OutcomeRecord,
  PredictionRecord,
  parsePredictionId,
  predictionId,
  RecordError,
  roundDp,
  roundSig,
  withinCommitWindow,
} from "./records";

const POOL = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const MINT = "So11111111111111111111111111111111111111112";
const HEX = "a".repeat(64);

const dp: DecisionPointInput = {
  batch: "c-2026-12-03T10:15Z",
  pool: POOL,
  mint: MINT,
  dex: "pumpswap",
  quote: "SOL",
  t0: 1796292900,
  offsetH: 6,
  model: HEX,
  fv: "F1",
  lv: "L1",
  featuresSha256: "b".repeat(64),
  gtScoreT0: 41.2,
  priceT0: 0.000000123456789,
  reserveT0: 31450.123456789,
};
const head: HeadInput = { pDeath: 0.7410004, pA: 0.69, pB: 0.702, lgd: 0.94, elFrac: 0.712 };

describe("prediction records", () => {
  it("builds one record per head with the spec field set", () => {
    const recs = buildPredictionRecords(dp, { 24: head, 72: head, 168: head });
    expect(recs.map((r) => r.h)).toEqual([24, 72, 168]);
    const r = recs[2]!;
    expect(Object.keys(r).sort()).toEqual(
      [
        "v",
        "kind",
        "batch",
        "pool",
        "mint",
        "dex",
        "quote",
        "t0",
        "offset_h",
        "model",
        "fv",
        "lv",
        "features_sha256",
        "h",
        "p_death",
        "p_a",
        "p_b",
        "gt_score_t0",
        "lgd",
        "el_frac",
        "price_t0",
        "reserve_t0",
      ].sort(),
    );
    expect(r.p_death).toBe(0.741);
    expect(r.reserve_t0).toBe(31450.123457);
    expect(r.price_t0).toBe(1.23457e-7); // 6 significant digits, not 6 dp (would be 0)
  });

  it("clips p_death to [0.001, 0.999]", () => {
    expect(buildPredictionRecord(dp, 24, { ...head, pDeath: 0 }).p_death).toBe(0.001);
    expect(buildPredictionRecord(dp, 24, { ...head, pDeath: 1 }).p_death).toBe(0.999);
    expect(() => buildPredictionRecord(dp, 24, { ...head, pDeath: Number.NaN })).toThrow(RecordError);
  });

  it("rejects invalid inputs with RecordError", () => {
    expect(() => buildPredictionRecord({ ...dp, priceT0: 0 }, 24, head)).toThrow(RecordError);
    expect(() => buildPredictionRecord({ ...dp, pool: "not-an-address" }, 24, head)).toThrow(RecordError);
    expect(() => buildPredictionRecord({ ...dp, batch: "a|b" }, 24, head)).toThrow(RecordError);
    expect(() => buildPredictionRecord(dp, 24, { ...head, pA: 1.5 })).toThrow(RecordError);
  });

  it("schema rejects unrounded floats and unknown fields", () => {
    const r = buildPredictionRecord(dp, 72, head);
    expect(PredictionRecord.safeParse({ ...r, lgd: 0.1234567 }).success).toBe(false);
    expect(PredictionRecord.safeParse({ ...r, extra: 1 }).success).toBe(false);
    expect(PredictionRecord.safeParse(JSON.parse(canonicalize(r))).success).toBe(true);
  });

  it("property: any finite p in [0,1] yields a valid, idempotently rounded record", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 1e-12, max: 1e6, noNaN: true }),
        (p, price) => {
          const r = buildPredictionRecord({ ...dp, priceT0: price }, 168, { ...head, pDeath: p });
          return (
            r.p_death >= 0.001 &&
            r.p_death <= 0.999 &&
            roundDp(r.p_death) === r.p_death &&
            roundSig(r.price_t0) === r.price_t0 &&
            r.price_t0 > 0
          );
        },
      ),
    );
  });
});

describe("prediction ids", () => {
  it("round-trips ids whose batch contains ':'", () => {
    const id = predictionId("c-2026-12-03T10:15Z", POOL, 72);
    expect(id).toBe(`c-2026-12-03T10:15Z:${POOL}:72`);
    expect(parsePredictionId(id)).toEqual({ batch: "c-2026-12-03T10:15Z", pool: POOL, h: 72 });
    expect(() => parsePredictionId(`c-1:${POOL}:48`)).toThrow(RecordError);
    expect(() => parsePredictionId("nope")).toThrow(RecordError);
  });
});

describe("outcome records", () => {
  const pid = predictionId("c-2026-12-03T10:15Z", POOL, 72);
  const base = {
    predictionId: pid,
    reason: null,
    deathTime: null,
    deathReason: null,
    endPrice: 0.0000000123456789,
    endPriceRatio: 0.1000004,
    endReserveUsd: 1999.5,
    tailVolumeUsd: 50,
    reserveObservedAt: 1796555000,
  } as const;

  it("derives h and died from the status", () => {
    const dead = buildOutcomeRecord({ ...base, status: "dead", deathTime: 1796554800, deathReason: "reserve" });
    expect(dead).toMatchObject({ h: 72, died: true, end_price: 1.23457e-8, end_price_ratio: 0.1 });
    expect(buildOutcomeRecord({ ...base, status: "alive" }).died).toBe(false);
    const u = buildOutcomeRecord({ ...base, status: "unresolvable", reason: "ohlcv", endPrice: null });
    expect(u.died).toBeNull();
  });

  it("rejects inconsistent status fields", () => {
    expect(() => buildOutcomeRecord({ ...base, status: "dead" })).toThrow(RecordError);
    expect(() => buildOutcomeRecord({ ...base, status: "alive", deathReason: "price" })).toThrow(RecordError);
    expect(() => buildOutcomeRecord({ ...base, status: "unresolvable" })).toThrow(RecordError);
    const ok = buildOutcomeRecord({ ...base, status: "alive" });
    expect(OutcomeRecord.safeParse({ ...ok, h: 24 }).success).toBe(false);
  });
});

describe("commit window", () => {
  it("accepts t0 ≤ s ≤ t0 + 3600 only", () => {
    expect(withinCommitWindow(100, 100)).toBe(true);
    expect(withinCommitWindow(100, 3700)).toBe(true);
    expect(withinCommitWindow(100, 3701)).toBe(false);
    expect(withinCommitWindow(100, 99)).toBe(false);
  });
});
