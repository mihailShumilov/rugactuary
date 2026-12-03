import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type Candle,
  type Decision,
  decideOutcome,
  floorToHour,
  HOUR_S,
  LabelError,
  type LabelInput,
  ohlcvAttemptDue,
  outcomeInput,
  parseOhlcvList,
  prepareSeries,
  type ReserveObservation,
  windowEnd,
} from "./labels";
import { buildOutcomeRecord, type HeadH } from "./records";

// s at 10:20:00 UTC; e = floor(s + H).
const S = 1_796_292_000 + 20 * 60;
const H: HeadH = 24;
const E = windowEnd(S, H);
const PRICE = 0.000123;
const RESERVE = 40_000;

/** Flat series of `n` hourly candles ending at c = e − 1 h. */
function flat(n: number, close = PRICE, v = 50, e = E): Candle[] {
  return Array.from({ length: n }, (_, k) => {
    const t = e - (n - k) * HOUR_S;
    return { t, o: close, h: close, l: close, c: close, v };
  });
}
const obs = (observedAt: number, present: boolean, reserveUsd: number | null = 30_000): ReserveObservation => ({
  observedAt,
  present,
  reserveUsd,
});
const endObs = (present = true, reserve: number | null = 30_000) => obs(E + 120, present, reserve);
const recheckObs = (present: boolean) => obs(E + 24 * HOUR_S + 60, present, present ? 30_000 : null);

function input(over: Partial<LabelInput> = {}): LabelInput {
  return {
    h: H,
    s: S,
    priceRef: PRICE,
    reserveRef: RESERVE,
    ohlcv: { kind: "valid", series: flat(30) },
    end: endObs(),
    recheck: null,
    now: E + 30 * HOUR_S,
    ...over,
  };
}
const final = (d: Decision) => {
  if (d.kind !== "final") throw new Error(`expected final, got wait:${d.waitingFor}`);
  return d.outcome;
};

describe("window and series", () => {
  it("e = floor_to_hour(s + H)", () => {
    expect(windowEnd(S, 24)).toBe(floorToHour(S) + 24 * HOUR_S);
    expect(windowEnd(floorToHour(S), 72)).toBe(floorToHour(S) + 72 * HOUR_S);
    expect(E % HOUR_S).toBe(0);
  });

  it("parses ohlcv_list tuples, rejects off-hour or non-finite values", () => {
    expect(parseOhlcvList([[E - HOUR_S, "1", 2, 0.5, 1.5, "10"]])).toEqual([
      { t: E - HOUR_S, o: 1, h: 2, l: 0.5, c: 1.5, v: 10 },
    ]);
    expect(() => parseOhlcvList([[E - 60, 1, 1, 1, 1, 1]])).toThrow(LabelError);
    expect(() => parseOhlcvList([[E, 1, 1, 1, "x", 1]])).toThrow(LabelError);
    expect(() => parseOhlcvList({})).toThrow(LabelError);
  });

  it("uses only candles with c + 1 h ≤ e and carries the last close forward with volume 0", () => {
    const candles: Candle[] = [
      { t: E, o: 9, h: 9, l: 9, c: 9, v: 999 }, // c + 1 h > e: never used
      { t: E - 5 * HOUR_S, o: 1, h: 1, l: 1, c: 2, v: 70 },
      { t: E - 7 * HOUR_S, o: 1, h: 1, l: 1, c: 1, v: 30 },
    ];
    const s = prepareSeries(candles, E) as Candle[];
    expect(s.map((c) => c.t)).toEqual([7, 6, 5, 4, 3, 2, 1].map((k) => E - k * HOUR_S));
    expect(s.map((c) => c.v)).toEqual([30, 0, 70, 0, 0, 0, 0]);
    expect(s.map((c) => c.c)).toEqual([1, 1, 2, 2, 2, 2, 2]);
  });

  it("an empty series (or only candles at or after e) is not valid", () => {
    expect(prepareSeries([], E)).toBeNull();
    expect(prepareSeries([{ t: E, o: 1, h: 1, l: 1, c: 1, v: 1 }], E)).toBeNull();
  });

  it("attempts: never before e + 1 h, then at e + 6 h and e + 24 h, at most 3", () => {
    expect(ohlcvAttemptDue(E, 0, null, E + HOUR_S - 1)).toBe(false);
    expect(ohlcvAttemptDue(E, 0, null, E + HOUR_S)).toBe(true);
    expect(ohlcvAttemptDue(E, 1, E + HOUR_S, E + 6 * HOUR_S - 1)).toBe(false);
    expect(ohlcvAttemptDue(E, 1, E + HOUR_S, E + 6 * HOUR_S)).toBe(true);
    expect(ohlcvAttemptDue(E, 2, E + 6 * HOUR_S, E + 24 * HOUR_S)).toBe(true);
    expect(ohlcvAttemptDue(E, 3, E + 24 * HOUR_S, E + 99 * HOUR_S)).toBe(false);
    // catching up after an outage: the protocol gaps (5 h, then 18 h) are kept, ±10 min jitter
    expect(ohlcvAttemptDue(E, 1, E + 30 * HOUR_S, E + 34 * HOUR_S)).toBe(false);
    expect(ohlcvAttemptDue(E, 1, E + 30 * HOUR_S, E + 35 * HOUR_S - 600)).toBe(true);
    expect(ohlcvAttemptDue(E, 2, E + 35 * HOUR_S, E + 52 * HOUR_S)).toBe(false);
    expect(ohlcvAttemptDue(E, 2, E + 35 * HOUR_S, E + 53 * HOUR_S)).toBe(true);
  });
});

describe("decision order (protocol P1 §3)", () => {
  it("1. price collapse: dead whatever the reserve; boundary 0.10 × price_ref is dead", () => {
    const series = [...flat(29), { t: E - HOUR_S, o: 1, h: 1, l: 1, c: PRICE * 0.1, v: 500 }];
    const o = final(decideOutcome(input({ ohlcv: { kind: "valid", series }, end: null, now: E + HOUR_S })));
    expect(o).toMatchObject({ status: "dead", deathReason: "price", deathTime: E, reason: null });
    expect(o.endPriceRatio).toBe(0.1);
    expect(o.lossFrac).toBe(0.9);
    const above = [...flat(29), { t: E - HOUR_S, o: 1, h: 1, l: 1, c: PRICE * 0.1001, v: 500 }];
    expect(final(decideOutcome(input({ ohlcv: { kind: "valid", series: above } }))).status).toBe("alive");
  });

  it("1. inactivity: volume over [e − I(H), e − 1 h] < $100 is dead; $100 is not", () => {
    for (const h of [24, 72, 168] as const) {
      const e = windowEnd(S, h);
      const I = { 24: 12, 72: 24, 168: 48 }[h];
      const old = flat(h, PRICE, 1000, e).map((c) => (c.t >= e - I * HOUR_S ? { ...c, v: 0 } : c));
      const quiet = old.map((c) => (c.t === e - I * HOUR_S ? { ...c, v: 99.99 } : c));
      const d = final(decideOutcome(input({ h, ohlcv: { kind: "valid", series: quiet }, end: null, now: e + HOUR_S })));
      expect(d).toMatchObject({ status: "dead", deathReason: "inactive", deathTime: e - I * HOUR_S });
      expect(d.tailVolumeUsd).toBe(99.99);
      // the candle just before e − I(H) does not count
      const before = old.map((c) => (c.t === e - (I + 1) * HOUR_S ? { ...c, v: 1e6 } : c));
      expect(
        final(decideOutcome(input({ h, ohlcv: { kind: "valid", series: before }, end: null, now: e + HOUR_S }))).status,
      ).toBe("dead");
      const busy = old.map((c) => (c.t === e - HOUR_S ? { ...c, v: 100 } : c));
      const alive = decideOutcome(
        input({ h, ohlcv: { kind: "valid", series: busy }, end: obs(e + 60, true), now: e + 30 * HOUR_S }),
      );
      expect(final(alive).status).toBe("alive");
    }
  });

  it("1 wins over delisted and over unavailable reserve", () => {
    const quiet = flat(30, PRICE, 0);
    const o = final(
      decideOutcome(input({ ohlcv: { kind: "valid", series: quiet }, end: endObs(false), recheck: recheckObs(false) })),
    );
    expect(o.deathReason).toBe("inactive");
  });

  it("price and inactivity both hold: the earliest death_time wins; ties go to price", () => {
    // closes collapse 3 h before e; volume zero for the whole series → inactive at e − 12 h
    const series = flat(30, PRICE, 0).map((c) => (c.t >= E - 3 * HOUR_S ? { ...c, c: PRICE / 20 } : c));
    expect(final(decideOutcome(input({ ohlcv: { kind: "valid", series } })))).toMatchObject({
      deathReason: "inactive",
      deathTime: E - 12 * HOUR_S,
    });
    // collapse 20 h before e (after s): price death time E − 20 h < E − 12 h
    const early = flat(30, PRICE, 0).map((c) => (c.t >= E - 20 * HOUR_S ? { ...c, c: PRICE / 20 } : c));
    expect(final(decideOutcome(input({ ohlcv: { kind: "valid", series: early } })))).toMatchObject({
      deathReason: "price",
      deathTime: E - 19 * HOUR_S,
    });
  });

  it("price death_time: earliest candle end in (s, e] from which every later close is below the threshold", () => {
    const low = PRICE / 50;
    // dip, recovery, final collapse at c = e − 4 h
    const series = flat(30).map((c) => (c.t === E - 10 * HOUR_S || c.t >= E - 4 * HOUR_S ? { ...c, c: low } : c));
    expect(final(decideOutcome(input({ ohlcv: { kind: "valid", series } }))).deathTime).toBe(E - 3 * HOUR_S);
    // collapsed since before s: the first candle end after s
    const all = flat(30, low);
    expect(final(decideOutcome(input({ ohlcv: { kind: "valid", series: all } }))).deathTime).toBe(
      floorToHour(S) + HOUR_S,
    );
  });

  it("collapse then recovery before e is alive (state at the window end)", () => {
    const series = flat(30).map((c) => (c.t === E - 5 * HOUR_S ? { ...c, c: PRICE / 100 } : c));
    expect(final(decideOutcome(input({ ohlcv: { kind: "valid", series } }))).status).toBe("alive");
  });

  it("2. delisted: absent at end and at the re-check (even without an OHLCV series)", () => {
    const o = final(decideOutcome(input({ end: endObs(false), recheck: recheckObs(false) })));
    expect(o).toMatchObject({ status: "dead", deathReason: "delisted", deathTime: E, endReserveUsd: null });
    expect(o.reserveObservedAt).toBe(E + 120);
    const f = final(
      decideOutcome(input({ ohlcv: { kind: "failed" }, end: endObs(false), recheck: recheckObs(false) })),
    );
    expect(f).toMatchObject({ status: "dead", deathReason: "delisted", endPrice: null, endPriceRatio: null });
  });

  it("2. waits for the re-check window before deciding a pool absent at e", () => {
    const d = decideOutcome(input({ end: endObs(false), recheck: null, now: E + 25 * HOUR_S }));
    expect(d).toEqual({ kind: "wait", waitingFor: "recheck" });
    // re-check window closed without a successful response: not delisted → reserve unavailable
    const closed = decideOutcome(input({ end: endObs(false), recheck: null, now: E + 26 * HOUR_S + 900 }));
    expect(final(closed)).toMatchObject({ status: "unresolvable", reason: "reserve" });
  });

  it("2 → 4: absent at e but present at the re-check is reserve unavailable", () => {
    expect(final(decideOutcome(input({ end: endObs(false), recheck: recheckObs(true) })))).toMatchObject({
      status: "unresolvable",
      reason: "reserve",
    });
  });

  it("3. no valid series after 3 attempts → unresolvable: ohlcv (delisted checked first)", () => {
    expect(final(decideOutcome(input({ ohlcv: { kind: "failed" } })))).toMatchObject({
      status: "unresolvable",
      reason: "ohlcv",
      endReserveUsd: 30_000,
    });
    expect(final(decideOutcome(input({ ohlcv: { kind: "failed" }, end: null })))).toMatchObject({ reason: "ohlcv" });
    // absent at e, present at re-check, no series: step 3 comes before step 4
    expect(
      final(decideOutcome(input({ ohlcv: { kind: "failed" }, end: endObs(false), recheck: recheckObs(true) }))),
    ).toMatchObject({ reason: "ohlcv" });
  });

  it("a pending OHLCV series blocks everything after step 1", () => {
    expect(
      decideOutcome(input({ ohlcv: { kind: "pending" }, end: endObs(false), recheck: recheckObs(false) })),
    ).toEqual({
      kind: "wait",
      waitingFor: "ohlcv",
    });
    expect(decideOutcome(input({ ohlcv: { kind: "pending" } })).kind).toBe("wait");
  });

  it("4. reserve unavailable: collector outage, non-numeric reserve, observation outside [e, e + 2 h]", () => {
    expect(final(decideOutcome(input({ end: null })))).toMatchObject({ status: "unresolvable", reason: "reserve" });
    expect(final(decideOutcome(input({ end: endObs(true, null) })))).toMatchObject({ reason: "reserve" });
    expect(final(decideOutcome(input({ end: obs(E + 2 * HOUR_S + 1, true) })))).toMatchObject({
      reason: "reserve",
      reserveObservedAt: null,
    });
    expect(final(decideOutcome(input({ end: obs(E - 1, true) })))).toMatchObject({ reason: "reserve" });
  });

  it("waits for the end window to close when no observation exists yet", () => {
    expect(decideOutcome(input({ end: null, now: E + HOUR_S }))).toEqual({
      kind: "wait",
      waitingFor: "end_observation",
    });
    expect(decideOutcome(input({ end: null, now: E + 2 * HOUR_S + 899 })).kind).toBe("wait");
    expect(decideOutcome(input({ end: null, now: E + 2 * HOUR_S + 900 })).kind).toBe("final");
  });

  it("5. reserve: dead at ≤ max($2,000, 0.15 × reserve_ref), alive above; the raw value is stored", () => {
    expect(final(decideOutcome(input({ end: endObs(true, 6000) })))).toMatchObject({
      status: "dead",
      deathReason: "reserve",
      deathTime: E,
      endReserveUsd: 6000,
    });
    expect(final(decideOutcome(input({ end: endObs(true, 6000.01) }))).status).toBe("alive");
    // the $2,000 floor
    expect(final(decideOutcome(input({ reserveRef: 10_000, end: endObs(true, 2000) }))).status).toBe("dead");
    expect(final(decideOutcome(input({ reserveRef: 10_000, end: endObs(true, 2000.5) }))).status).toBe("alive");
    expect(final(decideOutcome(input({ end: endObs(true, 0) }))).status).toBe("dead");
  });

  it("exact decimal thresholds: values exactly on 0.10 × price_ref or 0.15 × reserve_ref are dead", () => {
    // 0.1 × 0.125102 = 0.012510199999999999 in binary floats
    const ref = 0.125102;
    const series = flat(30, 0.0125102, 50);
    expect(final(decideOutcome(input({ priceRef: ref, ohlcv: { kind: "valid", series } }))).status).toBe("dead");
    expect(
      final(decideOutcome(input({ priceRef: ref, ohlcv: { kind: "valid", series: flat(30, 0.0125103, 50) } }))).status,
    ).toBe("alive");
    fc.assert(
      fc.property(fc.integer({ min: 100_000, max: 999_999 }), fc.integer({ min: -9, max: -1 }), (m, ex) => {
        const pRef = Number(`${m}e${ex}`);
        const pEnd = Number(`${m}e${ex - 1}`); // exactly 0.1 × pRef in decimal
        const o = final(decideOutcome(input({ priceRef: pRef, ohlcv: { kind: "valid", series: flat(30, pEnd, 50) } })));
        expect(o.status).toBe("dead");
      }),
    );
    fc.assert(
      fc.property(fc.integer({ min: 1_400_000_000, max: 9_999_999_999 }), (micro) => {
        const rRef = micro / 1e6 + 14_000; // ≥ 14,000 so 0.15 × ref > $2,000
        const rr = Number(rRef.toFixed(6));
        const exact = Number(((BigInt(Math.round(rr * 1e6)) * 15n) / 100n).toString()) / 1e6; // 0.15 × ref, 6 dp floor
        // only check refs whose 0.15 multiple has ≤ 6 decimals
        if (Math.round(rr * 1e6) % 20 !== 0) return;
        expect(final(decideOutcome(input({ reserveRef: rr, end: endObs(true, exact) }))).status).toBe("dead");
      }),
    );
  });

  it("alive outcome carries the end values and builds a valid outcome record", () => {
    const o = final(decideOutcome(input()));
    expect(o).toMatchObject({ status: "alive", endPrice: PRICE, endPriceRatio: 1, lossFrac: 0, tailVolumeUsd: 600 });
    const rec = buildOutcomeRecord(outcomeInput(`c-2026-12-03T10:15Z:${"P".padEnd(44, "1")}:24`, o));
    expect(rec).toMatchObject({ status: "alive", died: false, h: 24, end_reserve_usd: 30_000 });
  });

  it("every final outcome builds a valid outcome record", () => {
    const pid = `c-x:${"P".padEnd(44, "1")}:24`;
    const cases: LabelInput[] = [
      input(),
      input({ end: null }),
      input({ ohlcv: { kind: "failed" } }),
      input({ end: endObs(false), recheck: recheckObs(false) }),
      input({ end: endObs(true, 1) }),
      input({ ohlcv: { kind: "valid", series: flat(30, PRICE / 100, 0) } }),
    ];
    for (const c of cases) expect(() => buildOutcomeRecord(outcomeInput(pid, final(decideOutcome(c))))).not.toThrow();
  });
});

describe("monotonicity (property)", () => {
  const status = (i: LabelInput) => {
    const d = decideOutcome(i);
    return d.kind === "final" ? d.outcome.status : "wait";
  };
  const seriesArb = fc.array(
    fc.record({ c: fc.double({ min: 1e-9, max: 1e-3, noNaN: true }), v: fc.double({ min: 0, max: 500, noNaN: true }) }),
    { minLength: 1, maxLength: 40 },
  );
  const build = (xs: { c: number; v: number }[]): Candle[] =>
    xs.map((x, k) => ({ t: E - (xs.length - k) * HOUR_S, o: x.c, h: x.c, l: x.c, c: x.c, v: x.v }));
  const reserveArb = fc.option(fc.double({ min: 0, max: 1e6, noNaN: true }), { nil: null });

  it("a lower end price, lower volumes or a lower end reserve never turn dead into alive", () => {
    fc.assert(
      fc.property(
        seriesArb,
        reserveArb,
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (xs, reserve, fp, fv, fr) => {
          const base = input({ ohlcv: { kind: "valid", series: build(xs) }, end: endObs(true, reserve) });
          const before = status(base);
          const lowerPrice = build(xs.map((x, k) => (k === xs.length - 1 ? { ...x, c: x.c * fp } : x)));
          const lowerVol = build(xs.map((x) => ({ ...x, v: x.v * fv })));
          const variants = [
            { ...base, ohlcv: { kind: "valid" as const, series: lowerPrice } },
            { ...base, ohlcv: { kind: "valid" as const, series: lowerVol } },
            { ...base, end: endObs(true, reserve === null ? null : reserve * fr) },
          ];
          if (before === "dead") for (const v of variants) expect(status(v)).toBe("dead");
        },
      ),
    );
  });

  it("a higher price_ref or reserve_ref never turns dead into alive", () => {
    fc.assert(
      fc.property(seriesArb, reserveArb, fc.double({ min: 1, max: 100, noNaN: true }), (xs, reserve, k) => {
        const base = input({ ohlcv: { kind: "valid", series: build(xs) }, end: endObs(true, reserve) });
        if (status(base) !== "dead") return;
        expect(status({ ...base, priceRef: base.priceRef * k })).toBe("dead");
        expect(status({ ...base, reserveRef: base.reserveRef * k })).toBe("dead");
      }),
    );
  });

  it("exactly one outcome; dead rows always have a reason and a death_time in [s, e]", () => {
    fc.assert(
      fc.property(seriesArb, reserveArb, fc.boolean(), fc.boolean(), (xs, reserve, present, recheckPresent) => {
        const d = decideOutcome(
          input({
            ohlcv: { kind: "valid", series: build(xs) },
            end: endObs(present, reserve),
            recheck: recheckObs(recheckPresent),
          }),
        );
        const o = final(d);
        if (o.status === "dead") {
          expect(o.deathReason).not.toBeNull();
          expect(o.deathTime as number).toBeGreaterThanOrEqual(S);
          expect(o.deathTime as number).toBeLessThanOrEqual(E);
        } else expect(o.deathReason).toBeNull();
        if (o.status === "unresolvable") expect(o.reason).not.toBeNull();
        else expect(o.reason).toBeNull();
      }),
    );
  });

  it("carry-forward series always ends at c = e − 1 h with contiguous hours", () => {
    fc.assert(
      fc.property(fc.uniqueArray(fc.integer({ min: 1, max: 200 }), { minLength: 1, maxLength: 50 }), (ks) => {
        const s = prepareSeries(
          ks.map((k) => ({ t: E - k * HOUR_S, o: 1, h: 1, l: 1, c: k, v: 1 })),
          E,
        ) as Candle[];
        expect(s.at(-1)?.t).toBe(E - HOUR_S);
        for (let i = 1; i < s.length; i++) expect((s[i] as Candle).t - (s[i - 1] as Candle).t).toBe(HOUR_S);
        expect(s.length).toBe(Math.max(...ks));
        expect(s.at(-1)?.c).toBe(Math.min(...ks));
      }),
    );
  });
});
