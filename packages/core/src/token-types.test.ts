import { describe, expect, it } from "vitest";
import { kaplanMeier } from "./cohorts";
import { F1_FEATURES } from "./features";
import {
  cohortCurveView,
  computeDrivers,
  FEATURE_META,
  type FeatureRow,
  formatFeatureValue,
  scopeReasonText,
  skipReasonText,
} from "./token-types";

const row = (dev: number, trades: number): FeatureRow => ({ dev_sold_frac: dev, trades_last_6h: trades });

describe("copy", () => {
  it("states the scope reason honestly", () => {
    expect(scopeReasonText("reserve")).toBe("Outside model scope: pool reserve below $25,000");
    expect(scopeReasonText("weird")).toBe("Outside model scope: weird");
    expect(skipReasonText("scope:activity")).toContain("fewer than 20 trades");
    expect(skipReasonText("commit_late")).toContain("never published");
  });
});

describe("FEATURE_META", () => {
  it("covers every F1 feature", () => {
    for (const f of F1_FEATURES) expect(FEATURE_META[f]).toBeDefined();
  });
  it("formats values", () => {
    expect(formatFeatureValue("frac", 0.64)).toBe("64.0%");
    expect(formatFeatureValue("usd_log", 4.5)).toMatch(/^\$/);
    expect(formatFeatureValue("num", Number.NaN)).toBe("missing");
    expect(formatFeatureValue("hours", -1)).toBe("none");
  });
});

describe("computeDrivers", () => {
  const dead = Array.from({ length: 20 }, (_, i) => row(0.5 + i * 0.01, 10 + i));
  const alive = Array.from({ length: 20 }, (_, i) => row(i * 0.005, 200 + i));

  it("is insufficient below the row minimum", () => {
    const r = computeDrivers(row(0.6, 5), dead.slice(0, 3), alive.slice(0, 3));
    expect(r.status).toBe("insufficient");
    expect(r.items).toEqual([]);
  });

  it("ranks features where the token is near the dead rows", () => {
    const r = computeDrivers(row(0.6, 15), dead, alive);
    expect(r.status).toBe("ok");
    expect(r.items.map((d) => d.feature).sort()).toEqual(["dev_sold_frac", "trades_last_6h"]);
    expect(r.items[0]?.text).toContain("dead tokens: median");
  });

  it("omits features closer to survivors and ones with a missing value", () => {
    const r = computeDrivers({ dev_sold_frac: 0.01, trades_last_6h: null }, dead, alive);
    expect(r.items).toEqual([]);
  });
});

describe("cohortCurveView", () => {
  const obs = (n: number, deaths: number) =>
    Array.from({ length: n }, (_, i) => ({ duration: i < deaths ? 86_400 : 604_800, event: i < deaths }));
  it("withholds the curve below 30 rows", () => {
    const v = cohortCurveView("k", kaplanMeier(obs(29, 5)), 168);
    expect(v).toMatchObject({ n: 29, events: 5, shown: false, steps: [] });
  });
  it("shows steps in hours at 30 rows", () => {
    const v = cohortCurveView("k", kaplanMeier(obs(30, 10)), 168);
    expect(v.shown).toBe(true);
    expect(v.steps[0]).toMatchObject({ t_h: 24, deaths: 10 });
  });
});
