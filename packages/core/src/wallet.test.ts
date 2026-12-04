import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type WalletHolding, type WalletReportInput, walletRow, walletSummary } from "./wallet";

const mint = (i: number) => `${"A".repeat(31)}${"123456789ABCDEFGH"[i % 17]}`;
const holding = (i: number, value: number | null): WalletHolding => ({
  mint: mint(i),
  symbol: `T${i}`,
  name: null,
  value_usd: value,
  price_usd: null,
});
const ok = (p: number, elFrac: number, lgd: number, caveat?: string): WalletReportInput => ({
  status: "ok",
  model: { loss_head: 72 },
  heads: [
    { h: 24, p_death: p / 2, placeholder: null },
    { h: 72, p_death: p, placeholder: null },
    { h: 168, p_death: p, placeholder: null },
  ],
  losses: { el_frac: elFrac, lgd, ...(caveat ? { caveat } : {}) },
});

describe("walletRow", () => {
  it("prices a tracked holding at the loss head: EL = value × el_frac, if it dies = value × lgd", () => {
    expect(walletRow(holding(1, 200), ok(0.6, 0.5, 0.9, "too low"))).toEqual({
      mint: mint(1),
      symbol: "T1",
      value_usd: 200,
      status: "ok",
      p_death: 0.6,
      h: 72,
      el_usd: 100,
      tail_usd: 180,
      note: "too low",
    });
  });

  it("keeps untracked and out-of-scope holdings with a reason and no numbers", () => {
    expect(walletRow(holding(2, 50), null)).toMatchObject({ status: "not_tracked", el_usd: null, tail_usd: null });
    const r = walletRow(holding(3, 50), { status: "out_of_scope", text: "reserve below $25k" });
    expect(r).toMatchObject({ status: "out_of_scope", note: "reserve below $25k", p_death: null });
  });

  it("has no dollar figures when the holding has no USD value", () => {
    expect(walletRow(holding(4, null), ok(0.5, 0.4, 0.8))).toMatchObject({ el_usd: null, tail_usd: null });
  });
});

describe("walletSummary", () => {
  it("orders tracked rows by expected loss, then the rest by value; totals cover tracked rows only", () => {
    const rows = [
      walletRow(holding(1, 1000), null),
      walletRow(holding(2, 100), ok(0.5, 0.4, 0.9)), // EL 40
      walletRow(holding(3, 300), ok(0.5, 0.2, 0.9)), // EL 60
      walletRow(holding(4, 10), { status: "no_forecast", text: "late" }),
    ];
    const s = walletSummary(rows);
    expect(s.rows.map((r) => r.symbol)).toEqual(["T3", "T2", "T1", "T4"]);
    expect(s.totals).toEqual({ tracked: 2, tracked_value_usd: 400, el_usd: 100, tail_usd: 360 });
  });

  it("property: 0 ≤ EL ≤ value and 0 ≤ if-it-dies ≤ value per row; totals are the row sums", () => {
    const row = fc.record({
      value: fc.option(fc.double({ min: 0, max: 1e7, noNaN: true }), { nil: null }),
      p: fc.double({ min: 0, max: 1, noNaN: true }),
      el: fc.double({ min: 0, max: 1, noNaN: true }),
      lgd: fc.double({ min: 0, max: 1, noNaN: true }),
      tracked: fc.boolean(),
    });
    fc.assert(
      fc.property(fc.array(row, { maxLength: 30 }), (xs) => {
        const rows = xs.map((x, i) => walletRow(holding(i, x.value), x.tracked ? ok(x.p, x.el, x.lgd) : null));
        for (const r of rows) {
          if (r.el_usd !== null) expect(r.el_usd).toBeLessThanOrEqual((r.value_usd ?? 0) + 0.005);
          if (r.tail_usd !== null) expect(r.tail_usd).toBeLessThanOrEqual((r.value_usd ?? 0) + 0.005);
        }
        const s = walletSummary(rows);
        const tracked = rows.filter((r) => r.status === "ok");
        const sum = (f: (r: (typeof rows)[number]) => number | null) => tracked.reduce((a, r) => a + (f(r) ?? 0), 0);
        expect(s.totals.tracked).toBe(tracked.length);
        expect(s.totals.el_usd).toBeCloseTo(
          sum((r) => r.el_usd),
          1,
        );
        expect(s.totals.tail_usd).toBeCloseTo(
          sum((r) => r.tail_usd),
          1,
        );
        expect(s.rows).toHaveLength(rows.length);
      }),
    );
  });
});
