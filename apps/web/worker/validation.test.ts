import { sha256Hex, ValidationEntry } from "@rug-actuary/core";
import { describe, expect, it } from "vitest";
import { BUNDLED_LEDGER, type Ledger, type ValidationInputs, validationEntries } from "./validation";

const MAIN = "a".repeat(64);
const RATES = "b".repeat(64);
const UNSCORED = "c".repeat(64);
const ORPHAN = "f".repeat(64);

/** A `rugml evaluate` report.json (format rug-actuary-report/v1): one evaluated head, one thin, one infeasible. */
const report = (hash: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({
    format: "rug-actuary-report/v1",
    model_hash: hash,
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
      ...over,
    },
  });

async function inputs(
  o: { reportText?: string; ledgerSha?: string; scoredAt?: string; committedAt?: number } = {},
): Promise<ValidationInputs> {
  const text = o.reportText ?? report(MAIN);
  const sha = await sha256Hex(text);
  const ledger: Ledger = {
    [MAIN]: { scored_at: o.scoredAt ?? "2026-12-10T09:00:00Z", report_sha256: o.ledgerSha ?? sha },
  };
  return {
    committed: [MAIN, RATES, UNSCORED],
    ledger,
    kinds: new Map<string, string | null>([
      [MAIN, "lightgbm"],
      [RATES, "rates"],
      [UNSCORED, "logistic"],
    ]),
    reports: new Map([[MAIN, { text, sha256: sha }]]),
    modelCommittedAt: new Map([[MAIN, o.committedAt ?? Date.parse("2026-12-09T12:00:00Z") / 1000]]),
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
      flags: [],
    });
    expect(of(72, MAIN)).toMatchObject({ status: "insufficient_sample", n: 180, pools: 120, deaths: 30, brier: null });
    expect(of(168, MAIN)).toMatchObject({ status: "not_yet_evaluable", n: 40, pools: 33 });
    expect(of(24, RATES)?.status).toBe("not_applicable");
    expect(of(24, UNSCORED)?.status).toBe("not_scored");
    expect(entries).toHaveLength(9);
  });

  it("refuses a report whose SHA-256 differs from the committed ledger, and tolerates unreadable files", async () => {
    const mismatch = validationEntries(await inputs({ ledgerSha: "0".repeat(64) }));
    expect(mismatch.find((e) => e.model_hash === MAIN)).toMatchObject({ status: "not_scored", brier: null });
    expect(mismatch.find((e) => e.model_hash === MAIN)?.note).toMatch(/does not match/);
    const garbage = validationEntries(await inputs({ reportText: "{not json" }));
    expect(garbage.find((e) => e.model_hash === MAIN)?.status).toBe("not_scored");
    const noLedger = validationEntries({ ...(await inputs()), ledger: {} });
    expect(noLedger.filter((e) => e.model_hash === MAIN).every((e) => e.status === "not_scored")).toBe(true);
  });

  it("covers ledger hashes that never committed a forecast, flagged 'scored, not committed'", async () => {
    const base = await inputs();
    const text = report(ORPHAN);
    const sha = await sha256Hex(text);
    const entries = validationEntries({
      ...base,
      ledger: { ...base.ledger, [ORPHAN]: { scored_at: "2026-12-11T00:00:00Z", report_sha256: sha } },
      reports: new Map([...base.reports, [ORPHAN, { text, sha256: sha }]]),
    });
    expect(entries).toHaveLength(12);
    const orphan = entries.find((e) => e.h === 24 && e.model_hash === ORPHAN);
    expect(orphan).toMatchObject({ status: "reported", flags: ["scored_not_committed"] });
    expect(entries.find((e) => e.h === 24 && e.model_hash === MAIN)?.flags).toEqual([]);
  });

  it("flags a hash scored before the memo committing it confirmed", async () => {
    const late = Date.parse("2026-12-10T10:00:00Z") / 1000; // model memo after scored_at 09:00
    const entries = validationEntries(await inputs({ committedAt: late }));
    expect(entries.filter((e) => e.model_hash === MAIN).every((e) => e.flags.includes("scored_before_commit"))).toBe(
      true,
    );
  });

  it("downgrades an 'evaluated' head below the protocol §7 minimum sample to insufficient_sample", async () => {
    const thin = report(MAIN, {
      "24": {
        status: "evaluated",
        sample: { rows: 640, pools: 301, events: 12, non_events: 628, sufficient: true }, // < 20 deaths
        models: { main: { brier: 0.05, brier_ci95: { lo: 0.04, hi: 0.06 } } },
        paired_delta_brier: { main_minus_baseline_a: { delta: -0.1, ci95: { lo: -0.2, hi: -0.05 } } },
      },
    });
    const e = validationEntries(await inputs({ reportText: thin })).find((x) => x.h === 24 && x.model_hash === MAIN);
    expect(e).toMatchObject({ status: "insufficient_sample", n: 640, deaths: 12, brier: null, delta_brier_a: null });
    expect(e?.note).toMatch(/below the protocol §7 minimum/);
  });

  it("the bundled ledger (docs/decisions/data/validation-ledger.json) parses", () => {
    expect(typeof BUNDLED_LEDGER).toBe("object");
  });
});
