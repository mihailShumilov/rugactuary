import { sha256Hex, ValidationEntry } from "@rug-actuary/core";
import { describe, expect, it } from "vitest";
import { validationEntries } from "./validation";

const MAIN = "a".repeat(64);
const RATES = "b".repeat(64);
const UNSCORED = "c".repeat(64);

/** A `rugml evaluate` report.json (format rug-actuary-report/v1) with one evaluated, one thin and one infeasible head. */
const report = JSON.stringify({
  format: "rug-actuary-report/v1",
  model_hash: MAIN,
  heads: {
    "24": {
      status: "evaluated",
      sample: { rows: 640, pools: 301, events: 150, non_events: 490, sufficient: true },
      models: { main: { brier: 0.171, brier_ci95: { lo: 0.16, hi: 0.183 } } },
      paired_delta_brier: { main_minus_baseline_a: { delta: -0.012, ci95: { lo: -0.02, hi: -0.004 } } },
    },
    "72": {
      status: "insufficient sample",
      sample: { rows: 180, pools: 120, events: 30, non_events: 150, sufficient: false },
    },
    "168": { status: "not yet evaluable", rows: 40, pools: 33 },
  },
});

async function inputs(over: { reportText?: string; ledgerSha?: string } = {}) {
  const text = over.reportText ?? report;
  const sha = await sha256Hex(text);
  return {
    hashes: [MAIN, RATES, UNSCORED],
    kinds: new Map<string, string | null>([
      [MAIN, "lightgbm"],
      [RATES, "rates"],
      [UNSCORED, "logistic"],
    ]),
    ledgerText: JSON.stringify({
      [MAIN]: { scored_at: "2026-12-10T09:00:00Z", report_sha256: over.ledgerSha ?? sha, model_memo_sig: "x" },
    }),
    reports: new Map([[MAIN, { text, sha256: sha }]]),
    reportUrl: (h: string) => `https://example.test/public/validation/${h}.json`,
  };
}

describe("validationEntries", () => {
  it("reports scored heads from the published report, per (head, hash), and says why others are absent", async () => {
    const entries = validationEntries(await inputs());
    for (const e of entries) ValidationEntry.parse(e);
    const of = (h: number, hash: string) => entries.find((e) => e.h === h && e.model_hash === hash);
    expect(of(24, MAIN)).toMatchObject({
      status: "reported",
      n: 640,
      pools: 301,
      deaths: 150,
      brier: { value: 0.171, lo: 0.16, hi: 0.183 },
      delta_brier_a: { value: -0.012, lo: -0.02, hi: -0.004 },
      scored_at: "2026-12-10T09:00:00Z",
    });
    expect(of(72, MAIN)).toMatchObject({ status: "insufficient_sample", n: 180, pools: 120, deaths: 30, brier: null });
    expect(of(168, MAIN)).toMatchObject({ status: "not_yet_evaluable", n: 40, pools: 33 });
    expect(of(24, RATES)?.status).toBe("not_applicable");
    expect(of(24, UNSCORED)?.status).toBe("not_scored");
    expect(entries).toHaveLength(9);
  });

  it("refuses a report whose SHA-256 differs from the ledger, and tolerates unreadable files", async () => {
    const mismatch = validationEntries(await inputs({ ledgerSha: "0".repeat(64) }));
    expect(mismatch.find((e) => e.model_hash === MAIN)).toMatchObject({ status: "not_scored", brier: null });
    expect(mismatch.find((e) => e.model_hash === MAIN)?.note).toMatch(/does not match/);
    const garbage = validationEntries(await inputs({ reportText: "{not json" }));
    expect(garbage.find((e) => e.model_hash === MAIN)?.status).toBe("not_scored");
    const noLedger = validationEntries({ ...(await inputs()), ledgerText: null });
    expect(noLedger.filter((e) => e.model_hash === MAIN).every((e) => e.status === "not_scored")).toBe(true);
  });
});
