import { describe, expect, it } from "vitest";
import { backfillRowId, DatasetRow, featuresFromJson, lossFracOf, rowsToJsonl } from "./dataset";
import { F1_FEATURES } from "./features";

const feats = Object.fromEntries(F1_FEATURES.map((n, i) => [n, i % 3 ? i : null]));
const T0 = 1_796_256_000;

const backfill = {
  prediction_id: backfillRowId("P", 6, 72),
  pool: "P",
  pool_created_at: T0 - 6 * 3600,
  dex: "pumpswap",
  quote: "SOL",
  offset_h: 6,
  t0: T0,
  h: 72,
  s: T0,
  e: T0 + 72 * 3600,
  status: "unresolvable",
  death_reason: null,
  loss_frac: 0.25,
  model: null,
  p_death: null,
  p_a: null,
  p_b: null,
  features: feats,
  source: "backfill",
  provenance: {
    label_variant: "L1-PI",
    status_pi: "alive",
    strict_l1: "unresolvable:reserve",
    reserve_observed: false,
    scope_reserve: "proxy",
    min_vol_6h_usd: 1000,
    proxy: { mode: "auto", offset_h: 6, min_vol_6h_usd: 1000, precision: 0.7 },
    vol_6h_usd: 2000,
    trades_6h: 40,
    price_t0: 0.00123,
    features_sha256: "a".repeat(64),
    run_id: "bf-1",
    raw_keys: ["raw/poolOhlcv/x.json"],
    trades_prefix: "backfill/trades/P/",
  },
};

describe("DatasetRow", () => {
  it("accepts a backfill row and serializes it as one JSONL line", () => {
    expect(DatasetRow.parse(backfill).source).toBe("backfill");
    const line = rowsToJsonl([backfill]);
    expect(line.endsWith("\n")).toBe(true);
    expect(JSON.parse(line)).toEqual(backfill);
  });

  it("rejects wrong window ends, extra fields, probabilities on backfill rows and partial feature sets", () => {
    expect(() => DatasetRow.parse({ ...backfill, e: backfill.e + 1 })).toThrow();
    expect(() => DatasetRow.parse({ ...backfill, extra: 1 })).toThrow();
    expect(() => DatasetRow.parse({ ...backfill, p_death: 0.5 })).toThrow();
    const { age_h: _drop, ...partial } = feats;
    expect(() => DatasetRow.parse({ ...backfill, features: partial })).toThrow();
    expect(() =>
      DatasetRow.parse({ ...backfill, provenance: { ...backfill.provenance, reserve_observed: true } }),
    ).toThrow();
    // The strict-L1 column never says "alive" for a backfill row; status_pi carries the L1-PI view.
    expect(() => DatasetRow.parse({ ...backfill, status: "alive" })).toThrow(/strict L1/);
    expect(() => DatasetRow.parse({ ...backfill, provenance: { ...backfill.provenance, status_pi: "dead" } })).toThrow(
      /status_pi/,
    );
  });

  it("featuresFromJson keeps exactly the F1 names; lossFracOf clips", () => {
    expect(Object.keys(featuresFromJson(JSON.stringify(feats)))).toEqual([...F1_FEATURES]);
    expect(() => featuresFromJson("{}")).toThrow();
    expect(lossFracOf(null)).toBeNull();
    expect(lossFracOf(1.5)).toBe(0);
    expect(lossFracOf(-0.1)).toBe(1);
    expect(lossFracOf(0.25)).toBe(0.75);
  });
});
