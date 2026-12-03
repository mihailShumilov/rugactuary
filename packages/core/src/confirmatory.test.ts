import { describe, expect, it } from "vitest";
import { CONFIRMATORY_ANALYSIS_AT, CONFIRMATORY_WINDOW_END_LAG_S, ConfirmatoryResult } from "./api-types";
import {
  ConfirmatoryInputError,
  type ConfirmatoryModel,
  type ConfirmatoryRow,
  confirmatoryProtocolFailure,
  confirmatoryResultSha256,
  confirmatoryTest,
  confirmatoryVerdict,
  modelOrderViolations,
} from "./confirmatory";
import { BOOTSTRAP_SEED, type EvalRow, mulberry32 } from "./evaluation";
import { sha256Hex } from "./hash";
import { windowEnd } from "./labels";

const AT = CONFIRMATORY_ANALYSIS_AT;
const CUTOFF = AT - CONFIRMATORY_WINDOW_END_LAG_S;
const MAIN = "c".repeat(64);
const MAIN2 = "e".repeat(64);
const RATES = "d".repeat(64);
const A72 = "f".repeat(64); // lightgbm whose 72 h head is baseline_a
const MODELS: ReadonlyMap<string, ConfirmatoryModel> = new Map([
  [MAIN, { kind: "lightgbm", baselineAHeads: [168] }],
  [MAIN2, { kind: "lightgbm", baselineAHeads: [] }],
  [RATES, { kind: "rates", baselineAHeads: [] }],
  [A72, { kind: "lightgbm", baselineAHeads: [72, 168] }],
]);
const COMMITTED = AT - 5 * 86400;

type Opt = { h?: number; hash?: string; committedAt?: number; confirmedAt?: number; prefix?: string };

/** n records over `pools` pools and 5 commit days; the model is sharper than p_a by `edge`. */
function rows(n: number, pools: number, edge: number, o: Opt = {}): ConfirmatoryRow[] {
  const rand = mulberry32(42);
  const h = o.h ?? 72;
  return Array.from({ length: n }, (_, i) => {
    const dead = rand() < 0.3;
    const pA = 0.3;
    const p = Math.min(0.999, Math.max(0.001, dead ? pA + edge : pA - edge));
    const id = `${o.prefix ?? `h${h}`}:${String(i).padStart(4, "0")}`;
    const ev: EvalRow = {
      id,
      pool: `p${i % pools}`,
      commitDay: `2026-12-0${(i % 5) + 4}`,
      p,
      pA,
      pB: null,
      status: dead ? "dead" : "alive",
      reason: null,
      deathReason: dead ? "price" : null,
    };
    return {
      id,
      h,
      model_hash: o.hash ?? MAIN,
      committedAt: o.committedAt ?? COMMITTED,
      outcome: { ev, resolveBatchId: `r-${h}-${i % 3}`, resolveConfirmedAt: o.confirmedAt ?? AT - 3600 },
    };
  });
}

const run = (rs: readonly ConfirmatoryRow[], resamples = 50) => confirmatoryTest(rs, MODELS, { resamples });

describe("confirmatoryTest (protocol P1 §7): head hierarchy", () => {
  it("72 h sufficient: reports 72 h, no fallback, and the 24 h rows play no part", async () => {
    const r72 = rows(400, 150, 0.2);
    const r = await run([...r72, ...rows(400, 150, -0.3, { h: 24 })], 200);
    expect(r).toMatchObject({ head: 72, fallback_used: false, primary_sample: null, status: "beats_a", n: 400 });
    expect(r.resolve_batches).toEqual(["r-72-0", "r-72-1", "r-72-2"]);
    expect(r).toEqual(await run(r72, 200));
    const w = (c: { lo: number; hi: number } | null) => (c ? c.hi - c.lo : -1);
    expect(r.ci_used).toBe(w(r.ci_day) > w(r.ci_pool) ? "day" : "pool");
    expect((r.ci_used === "day" ? r.ci_day : r.ci_pool)?.hi).toBeLessThan(0);
    expect(confirmatoryVerdict(r)).toMatch(/^72 h: The committed non-baseline models \(pooled: cccccccccccc\) beat/);
  });

  it("72 h insufficient, 24 h sufficient: reports 24 h with fallback_used and the 72 h counts", async () => {
    const r = await run([...rows(400, 90, 0.2), ...rows(400, 150, 0.2, { h: 24 })], 200);
    expect(r).toMatchObject({ head: 24, fallback_used: true, status: "beats_a", n: 400, pools: 150 });
    expect(r.primary_sample).toEqual({ n: 400, pools: 90, deaths: expect.any(Number), survivals: expect.any(Number) });
    expect((r.primary_sample?.deaths ?? 0) + (r.primary_sample?.survivals ?? 0)).toBe(400);
    expect(r.resolve_batches).toEqual(["r-24-0", "r-24-1", "r-24-2"]);
    const v = confirmatoryVerdict(r);
    expect(v).toMatch(/^24 h \(fallback\): /);
    expect(v).toMatch(/The 72 h rows \(400 rows, 90 pools, \d+ deaths\) missed the minimum sample/);
    expect(() => ConfirmatoryResult.parse({ v: 1, computed_at: AT + 10, ...r })).not.toThrow();
  });

  it("both insufficient: not evaluable (head 24, fallback used), no CI, no claim", async () => {
    const r = await run([...rows(400, 90, 0.2), ...rows(150, 150, 0.2, { h: 24 })]);
    expect(r).toMatchObject({
      status: "not_evaluable",
      head: 24,
      fallback_used: true,
      n: 150,
      ci_pool: null,
      ci_day: null,
      ci_used: null,
    });
    expect(r.primary_sample?.pools).toBe(90);
    expect(confirmatoryVerdict(r)).toMatch(
      /^Not evaluable: .*neither the 72 h rows \(400 rows, 90 pools\) nor the 24 h fallback rows \(150 rows, 150 pools\).*no claim is made either way\.$/,
    );
  });

  it("a negative result says so and names §9 without claiming a ship", async () => {
    const r = await run(rows(400, 150, -0.05));
    expect(r.status).toBe("does_not_beat_a");
    const v = confirmatoryVerdict(r);
    expect(v).toMatch(/^72 h: The committed non-baseline models \(pooled: cccccccccccc\) do not beat baseline A/);
    expect(v).toMatch(/Protocol §9 then calls for shipping the best-calibrated model\.$/);
  });

  it("is deterministic (seed 20261203) and independent of input order", async () => {
    const all = [...rows(400, 150, 0.05), ...rows(300, 120, 0.05, { h: 24 })];
    const shuffled = [...all].sort(() => 0).reverse();
    const a = await confirmatoryTest(all, MODELS);
    const b = await confirmatoryTest(shuffled, MODELS);
    expect(a.seed).toBe(BOOTSTRAP_SEED);
    expect(BOOTSTRAP_SEED).toBe(20261203);
    expect(a.resamples).toBe(1000);
    expect(b).toEqual(a);
    const res = (x: typeof a) => ConfirmatoryResult.parse({ v: 1, computed_at: AT + 10, ...x });
    expect(await confirmatoryResultSha256(res(b))).toBe(await confirmatoryResultSha256(res(a)));
  });
});

describe("confirmatoryTest (protocol P1 §7): eligible rows", () => {
  it("(a) excludes rates hashes and baseline_a heads, and lists them", async () => {
    const base = rows(400, 150, 0.2);
    const noise = [
      ...rows(50, 50, -0.3, { hash: RATES, prefix: "rates" }),
      ...rows(50, 50, -0.3, { hash: A72, prefix: "a72", committedAt: COMMITTED - 86400 }),
    ];
    const r = await run([...base, ...noise]);
    const clean = await run(base);
    expect(r.n).toBe(400);
    expect(r.delta_brier).toBe(clean.delta_brier);
    expect(r.rows_sha256).toBe(clean.rows_sha256);
    expect(r.rates_hashes).toEqual([RATES]);
    expect(r.baseline_a_head_hashes).toEqual([A72]);
    expect(r.hashes).toEqual([MAIN]);
  });

  it("(b) keeps rows whose window end is at most analysis − 30 h, by floor_hour(s + h)", async () => {
    // s such that e = floor_hour(s + 72 h) is exactly the cutoff, and one hour later.
    const sAt = CUTOFF - 72 * 3600 + 1799;
    expect(windowEnd(sAt, 72)).toBe(CUTOFF);
    const sLate = sAt + 3600;
    const edge = rows(5, 5, 0, { committedAt: sAt, prefix: "edge" });
    const late = rows(5, 5, 0, { committedAt: sLate, prefix: "late" });
    const r = await run([...rows(400, 150, 0.2), ...edge, ...late]);
    expect(r.n).toBe(405);
    expect(r.window_end_cutoff).toBe(CUTOFF);
    expect(new Date(CUTOFF * 1000).toISOString()).toBe("2026-12-13T18:00:00.000Z");
  });

  it("(c)+(d): counts rows failing them; selects by the on-chain time of the resolve batch", async () => {
    const base = rows(400, 150, 0.2);
    const lateBatch = rows(6, 6, 0, { confirmedAt: AT + 1, prefix: "late" });
    const atEdge = rows(2, 2, 0, { confirmedAt: AT, prefix: "edge" });
    const pending = rows(3, 3, 0, { prefix: "pend" }).map((x) => ({ ...x, outcome: null }));
    const unres = rows(5, 5, 0, { prefix: "unres" }).map((x) =>
      x.outcome ? { ...x, outcome: { ...x.outcome, ev: { ...x.outcome.ev, status: "unresolvable" as const } } } : x,
    );
    const noPa = rows(7, 7, 0, { prefix: "nopa" }).map((x) =>
      x.outcome ? { ...x, outcome: { ...x.outcome, ev: { ...x.outcome.ev, pA: null } } } : x,
    );
    const r = await run([...base, ...lateBatch, ...atEdge, ...pending, ...unres, ...noPa]);
    expect(r.n).toBe(402);
    expect(r.unresolved).toBe(9);
    expect(r.unresolvable).toBe(5);
    expect(r.dropped_no_pa).toBe(7);
    const ids = [...base, ...atEdge].map((x) => x.id).sort();
    expect(r.rows_sha256).toBe(await sha256Hex(ids.join("\n")));
  });

  it("(c) corrections: uses the latest outcome confirmed at or before the analysis time", async () => {
    const base = rows(400, 150, 0.2);
    const first = base[0];
    if (!first?.outcome) throw new Error("fixture");
    const flip = (status: "dead" | "alive", at: number, batch: string): ConfirmatoryRow => ({
      ...first,
      outcome: {
        ev: { ...first.outcome!.ev, status, deathReason: status === "dead" ? "price" : null },
        resolveBatchId: batch,
        resolveConfirmedAt: at,
      },
    });
    const other = first.outcome.ev.status === "dead" ? "alive" : "dead";
    const corrected = await run([...base, flip(other, AT - 10, "r-corr")]);
    const ignored = await run([...base, flip(other, AT + 10, "r-after")]);
    const clean = await run(base);
    expect(corrected.n).toBe(400);
    expect(corrected.deaths).toBe(clean.deaths + (other === "dead" ? 1 : -1));
    expect(corrected.resolve_batches).toContain("r-corr");
    expect(ignored).toEqual(clean);
  });

  it("fails closed when a committed hash has no verified model", async () => {
    const stray = rows(1, 1, 0, { hash: "a".repeat(64), prefix: "stray" });
    await expect(run([...rows(10, 10, 0), ...stray])).rejects.toThrow(ConfirmatoryInputError);
  });
});

describe("no-revert rule (§7)", () => {
  const c = (model_hash: string, committedAt: number) => ({ model_hash, committedAt });

  it("is clean for M0 → M0.1 → trained, and ignores commits at or after the analysis time", () => {
    expect(modelOrderViolations([c(RATES, 1), c(RATES, 2), c(MAIN, 3), c(MAIN2, 4), c(RATES, AT)], MODELS, AT)).toEqual(
      [],
    );
  });

  it("flags a rates hash after a non-rates hash, and a baseline_a head after a trained head", () => {
    const v = modelOrderViolations([c(MAIN, 10), c(RATES, 20), c(A72, 30), c(A72, 31)], MODELS, AT);
    expect(v).toEqual(
      [
        { model_hash: RATES, rule: "baseline_a_head_after_trained", h: 24, first_at: 20 },
        { model_hash: RATES, rule: "baseline_a_head_after_trained", h: 72, first_at: 20 },
        { model_hash: RATES, rule: "rates_after_non_rates", h: null, first_at: 20 },
        { model_hash: A72, rule: "baseline_a_head_after_trained", h: 72, first_at: 30 },
      ].sort((a, b) => (a.model_hash < b.model_hash ? -1 : a.model_hash > b.model_hash ? 1 : 0)),
    );
  });

  it("is reported with the result and in the verdict", async () => {
    const r = await run([
      ...rows(400, 150, 0.2),
      ...rows(2, 2, 0, { hash: RATES, committedAt: COMMITTED + 60, prefix: "m0" }),
    ]);
    expect(r.order_violations.map((x) => x.rule)).toContain("rates_after_non_rates");
    expect(confirmatoryVerdict(r)).toMatch(/Protocol breach: \d+ no-revert violation/);
  });
});

describe("protocol failure and verdicts", () => {
  it("protocol_failure is distinct from not_evaluable and validates", async () => {
    const r = await confirmatoryProtocolFailure([RATES, MAIN, MAIN]);
    expect(r.status).toBe("protocol_failure");
    expect(r.unverified_hashes).toEqual([MAIN, RATES]);
    expect(() => ConfirmatoryResult.parse({ v: 1, computed_at: AT + 10, ...r })).not.toThrow();
    expect(confirmatoryVerdict(r)).toMatch(/^Protocol failure: not every committed model.json verified/);
  });

  it("without a stored result: scheduled before the analysis time, pending after it", () => {
    expect(confirmatoryVerdict(null)).toMatch(/runs once at 2026-12-15 00:00:00 UTC on the 72 h head/);
    expect(confirmatoryVerdict(null, { now: AT - 1 })).toMatch(/runs once at/);
    expect(confirmatoryVerdict(null, { now: AT + 60 })).toMatch(
      /^Pending: the confirmatory test is computed at the first nightly run after 2026-12-15 00:00:00 UTC/,
    );
  });
});
