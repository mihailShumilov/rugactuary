import { getTableConfig } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import * as s from "./schema";

describe("schema", () => {
  it("declares every table from BUILD_SPEC §6.5 (+ reserve_observations, ADR 002; resolver_ohlcv, resolver; confirmatory_results, gate_usage_snapshots, 0006; sol_price_snapshots, web_daily_usage, 0008 ADR 008; model_*, 0012 ADR 012; cg_key_outages, web_aggregates, 0014)", () => {
    const names = Object.values(s)
      .map((t) => getTableConfig(t).name)
      .sort();
    expect(names).toEqual([
      "api_usage",
      "backfill_labels",
      "backfill_points",
      "backfill_pools",
      "backfill_progress",
      "backfill_runs",
      "batches",
      "cg_key_outages",
      "cohort_stats",
      "confirmatory_results",
      "decision_points",
      "features",
      "gate_usage_snapshots",
      "metrics_snapshots",
      "model_activations",
      "model_builds",
      "model_validations",
      "outcomes",
      "pools",
      "predictions",
      "reserve_observations",
      "resolver_ohlcv",
      "snapshots",
      "sol_price_snapshots",
      "train_rows",
      "web_aggregates",
      "web_daily_usage",
    ]);
  });

  it("uses snake_case columns and integer unix-second times", () => {
    const cols = getTableConfig(s.predictions).columns;
    expect(cols.map((c) => c.name)).toContain("p_death");
    expect(cols.find((c) => c.name === "t0")?.columnType).toBe("SQLiteInteger");
  });
});
