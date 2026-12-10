/**
 * Golden parity (BUILD_SPEC §7.6, blocks merge): core must reproduce ml/'s golden.json within 1e-9 (raw) and
 * 1e-12 (calibrated). Fixtures are produced from synthetic data by ml/scripts/parity-fixture.sh and committed, so
 * this test needs no Python. Loading model.json also proves that the Python JCS model_hash equals core's.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { F1_FEATURES } from "./features";
import { computeModelHash, type HeadModel, loadModel, type Model, ModelError, predictHead, scoreHead } from "./model";
import { HEADS_H } from "./records";

type Expected = { raw: number; p_raw: number; p_cal: number } | null;
type GoldenHead = { main: Expected; b: Expected; p: number; p_a: number; p_b: number | null };
type Golden = {
  format: string;
  model_hash: string;
  tolerance: { raw: number; calibrated: number };
  vectors: {
    id: string;
    dex: string;
    offset_h: number;
    features: Record<string, number | null>;
    heads: Record<string, GoldenHead>;
  }[];
};

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8"));
const golden = fixture("golden-synthetic.json") as Golden;
/** The real M1 model and its golden vectors (docs/decisions/data/m1, from ml/ on resolved forward rows). */
const m1 = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../docs/decisions/data/m1/${name}`, import.meta.url), "utf8"));
const goldenM1 = m1("golden.json") as Golden;
/** Optional: a candidate model directory (model.json + golden.json), e.g. M3 or a nightly build (ADR 011 gate). */
const candidateDir = process.env.PARITY_MODEL_DIR;
const candidate = (name: string): unknown => JSON.parse(readFileSync(`${candidateDir}/${name}`, "utf8"));
const extraCases = candidateDir
  ? ([
      ["candidate (PARITY_MODEL_DIR)", candidate("golden.json") as Golden, () => candidate("model.json"), 150],
    ] as const)
  : [];
const vec = (f: Record<string, number | null>) => F1_FEATURES.map((n) => f[n] ?? Number.NaN);

describe("golden parity with ml/ (synthetic fixture)", () => {
  it("has 200 vectors including NaN, the BUILD_SPEC tolerances and both head kinds", () => {
    expect(golden.format).toBe("rug-actuary-golden/v1");
    expect(golden.vectors).toHaveLength(200);
    expect(golden.tolerance).toEqual({ raw: 1e-9, calibrated: 1e-12 });
    expect(golden.vectors.some((v) => Object.values(v.features).includes(null))).toBe(true);
    const kinds = new Set(golden.vectors.flatMap((v) => Object.values(v.heads).map((h) => h.main === null)));
    expect(kinds).toEqual(new Set([true, false]));
  });

  it.each([
    ["synthetic", golden, () => fixture("model-synthetic.json"), 600],
    ["M1 (committed data)", goldenM1, () => m1("model.json"), 150],
    ...extraCases,
  ] as const)("reproduces raw, calibrated and record probabilities: %s", async (_name, golden, load, minCompared) => {
    const model = await loadModel(load(), golden.model_hash);
    expect(model.kind).toBe("lightgbm");
    if (model.kind !== "lightgbm") return;
    const worst = { raw: 0, pRaw: 0, pCal: 0, p: 0 };
    let compared = 0;
    const cmp = (head: HeadModel | undefined, exp: Expected, x: number[]) => {
      if (exp === null) {
        if (head !== undefined) expect(scoreHead(head, x)).toBeNull();
        return;
      }
      expect(head).toBeDefined();
      const s = scoreHead(head as HeadModel, x);
      expect(s).not.toBeNull();
      if (s === null) return;
      worst.raw = Math.max(worst.raw, Math.abs(s.raw - exp.raw));
      worst.pRaw = Math.max(worst.pRaw, Math.abs(s.pRaw - exp.p_raw));
      worst.pCal = Math.max(worst.pCal, Math.abs(s.pCal - exp.p_cal));
      compared++;
    };
    for (const v of golden.vectors) {
      const x = vec(v.features);
      for (const h of HEADS_H) {
        const g = v.heads[`${h}`];
        if (g === undefined) throw new Error(`golden lacks head ${h}`);
        cmp(model.heads[`${h}`], g.main, x);
        cmp(model.baseline_b?.heads[`${h}`], g.b, x);
        const r = predictHead(model, { h, dex: v.dex, quote: "SOL", offsetH: v.offset_h, features: x });
        worst.p = Math.max(worst.p, Math.abs(r.p - g.p), Math.abs((r.pA ?? -1) - g.p_a));
        if (g.p_b === null) expect(r.pB).toBeNull();
        else worst.p = Math.max(worst.p, Math.abs((r.pB ?? -1) - g.p_b));
      }
    }
    expect(compared).toBeGreaterThan(minCompared);
    expect(worst.raw).toBeLessThanOrEqual(golden.tolerance.raw);
    expect(worst.pRaw).toBeLessThanOrEqual(golden.tolerance.raw);
    expect(worst.pCal).toBeLessThanOrEqual(golden.tolerance.calibrated);
    expect(worst.p).toBeLessThanOrEqual(golden.tolerance.calibrated);
  });

  it("a logistic model (baseline B shipped as main) gives p = p_b = golden baseline B", async () => {
    const model = await loadModel(fixture("model-synthetic-logistic.json"));
    expect(model.kind).toBe("logistic");
    for (const v of golden.vectors.slice(0, 60)) {
      for (const h of HEADS_H) {
        const g = v.heads[`${h}`] as GoldenHead;
        const r = predictHead(model, { h, dex: v.dex, quote: "SOL", offsetH: v.offset_h, features: vec(v.features) });
        expect(Math.abs((r.pA ?? -1) - g.p_a)).toBeLessThanOrEqual(1e-12);
        if (g.p_b === null) {
          expect(r.pB).toBeNull();
          expect(r.p).toBe(r.pA);
        } else {
          expect(Math.abs(r.p - g.p_b)).toBeLessThanOrEqual(1e-12);
          expect(r.pB).toBe(r.p);
        }
      }
    }
  });
});

describe("trained model.json validation", () => {
  const base = () => structuredClone(fixture("model-synthetic.json")) as Record<string, unknown> & Model;
  const rehash = async (m: Record<string, unknown>) => ({ ...m, model_hash: await computeModelHash(m) });

  it("refuses a tampered tree", async () => {
    const m = base();
    if (m.kind !== "lightgbm") throw new Error("fixture kind");
    const head = m.heads["24"];
    if (head.kind !== "lightgbm") throw new Error("fixture head 24 untrained");
    const t = head.lightgbm.tree_info[0];
    if (t === undefined) throw new Error("no trees");
    t.shrinkage = 0.5;
    await expect(loadModel(m)).rejects.toThrow(/model_hash/);
  });

  it("refuses features out of F1 order, bad splits, bad knots and a wrong feature count", async () => {
    const m = base();
    if (m.kind !== "lightgbm") throw new Error("fixture kind");
    const swapped = [...m.features];
    [swapped[0], swapped[1]] = [swapped[1] as string, swapped[0] as string];
    await expect(loadModel(await rehash({ ...m, features: swapped }))).rejects.toThrow(ModelError);
    await expect(loadModel(await rehash({ ...m, splits: { T_a: 10, T_cut: 10, T_end: 20 } }))).rejects.toThrow(
      /T_a < T_cut/,
    );
    const noP90: Record<string, unknown> = { ...m };
    delete noP90.lgd_p90;
    await expect(loadModel(await rehash(noP90))).rejects.toThrow(/lgd_p90/);
    const noHead: Record<string, unknown> = { ...m };
    delete noHead.loss_head;
    await expect(loadModel(await rehash(noHead))).rejects.toThrow(/loss_head/);
    expect(m.loss_head).toBe(72);
    const bad = structuredClone(m);
    const h = bad.heads["24"];
    if (h.kind !== "lightgbm") throw new Error("fixture head 24 untrained");
    h.calibration.x = [...h.calibration.x].reverse();
    await expect(loadModel(await rehash(bad))).rejects.toThrow(/strictly increasing/);
    const ok = await loadModel(m);
    expect(() => predictHead(ok, { h: 24, dex: "pumpswap", quote: "SOL", offsetH: 1, features: [1, 2, 3] })).toThrow(
      ModelError,
    );
  });

  it("a baseline_a head predicts baseline A and reports the rate cell", async () => {
    const m = await loadModel(fixture("model-synthetic.json"));
    if (m.kind !== "lightgbm" || m.heads["168"].kind !== "baseline_a") throw new Error("fixture: 168 h is baseline_a");
    const r = predictHead(m, {
      h: 168,
      dex: "pumpswap",
      quote: "SOL",
      offsetH: 1,
      features: F1_FEATURES.map(() => Number.NaN),
    });
    expect(r.p).toBe(r.pA);
    expect(r.pB).toBeNull();
    expect(r.cell).toMatch(/^168/);
  });
});
