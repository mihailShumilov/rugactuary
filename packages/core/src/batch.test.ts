import { createHash } from "node:crypto";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { BatchError, buildBatch, commitBatchesHash, compareUtf8, parseBatchJsonl } from "./batch";
import { fromHex } from "./hash";
import { leafHash, verifyProof } from "./merkle";
import { brierScore, formatBrier, resolveBatchBrier } from "./metrics";
import {
  buildOutcomeRecord,
  buildPredictionRecord,
  type DecisionPointInput,
  type HeadH,
  type PredictionRecord,
  predictionId,
} from "./records";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const addr = (i: number) => {
  let s = "";
  let x = i;
  do {
    s = B58[x % 58] + s;
    x = Math.floor(x / 58);
  } while (x > 0);
  return `A${s.padStart(43, "1")}`;
};

const dp = (pool: string, batch = "c-2026-12-03T10:15Z"): DecisionPointInput => ({
  batch,
  pool,
  mint: addr(999),
  dex: "meteora-damm-v2",
  quote: "USDC",
  t0: 1796292900,
  offsetH: 24,
  model: "c".repeat(64),
  fv: "F1",
  lv: "L1",
  featuresSha256: "d".repeat(64),
  gtScoreT0: null,
  priceT0: 0.0042,
  reserveT0: 40000,
});
const pred = (pool: string, h: HeadH, p = 0.5, batch?: string) =>
  buildPredictionRecord(dp(pool, batch), h, { pDeath: p, pA: null, pB: 0.4, lgd: 0.9, elFrac: 0.45 });

const sha = (...parts: Uint8Array[]) => new Uint8Array(createHash("sha256").update(Buffer.concat(parts)).digest());

describe("buildBatch", () => {
  it("orders leaves by prediction id (UTF-8 bytes) regardless of input order", async () => {
    const recs = [pred(addr(3), 168), pred(addr(1), 24), pred(addr(3), 24), pred(addr(1), 72)];
    const a = await buildBatch(recs);
    const b = await buildBatch([...recs].reverse());
    expect(a.root).toBe(b.root);
    expect(a.entries.map((e) => e.id)).toEqual(
      [...recs.map((r) => predictionId(r.batch, r.pool, r.h))].sort((x, y) => compareUtf8(x, y)),
    );
    // "168" < "24" < "72" in byte order
    expect(a.entries.filter((e) => e.record.pool === addr(3)).map((e) => e.record.h)).toEqual([168, 24]);
  });

  it("matches an independent leaf/root computation and JSONL layout", async () => {
    const recs = [pred(addr(1), 24), pred(addr(2), 24), pred(addr(3), 24)];
    const built = await buildBatch(recs);
    const lines = new TextDecoder().decode(built.jsonl).split("\n");
    expect(lines.at(-1)).toBe("");
    const leaves = lines.slice(0, -1).map((l) => sha(Uint8Array.of(0), new TextEncoder().encode(l)));
    const node = (l: Uint8Array, r: Uint8Array) => sha(Uint8Array.of(1), l, r);
    const [a, b, c] = leaves as [Uint8Array, Uint8Array, Uint8Array];
    expect(built.root).toBe(Buffer.from(node(node(a, b), node(c, c))).toString("hex"));
    expect(built.n).toBe(3);
  });

  it("rejects empty, duplicate, mixed-kind, mixed-batch and mixed-head batches", async () => {
    await expect(buildBatch([])).rejects.toThrow(BatchError);
    await expect(buildBatch([pred(addr(1), 24), pred(addr(1), 24)])).rejects.toThrow(/duplicate/);
    await expect(buildBatch([pred(addr(1), 24), pred(addr(2), 24, 0.5, "c-other")])).rejects.toThrow(/batches/);
    const o = (h: HeadH) =>
      buildOutcomeRecord({
        predictionId: predictionId("c-1", addr(1), h),
        status: "alive",
        reason: null,
        deathTime: null,
        deathReason: null,
        endPrice: 1,
        endPriceRatio: 1,
        endReserveUsd: 30000,
        tailVolumeUsd: 1000,
        reserveObservedAt: 1,
      });
    await expect(buildBatch<PredictionRecord | ReturnType<typeof o>>([pred(addr(1), 24), o(24)])).rejects.toThrow(
      /mixed/,
    );
    await expect(buildBatch([o(24), o(72)])).rejects.toThrow(/single head/);
    await expect(buildBatch([{ ...pred(addr(1), 24), p_death: 0.5000001 }])).rejects.toThrow(BatchError);
  });

  it("property: root is permutation-invariant, every proof verifies, JSONL round-trips", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.tuple(fc.nat(500), fc.constantFrom<HeadH>(24, 72, 168)), {
          minLength: 1,
          maxLength: 30,
          selector: ([i, h]) => `${i}:${h}`,
        }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.nat(),
        async (keys, p, seed) => {
          const recs = keys.map(([i, h]) => pred(addr(i), h, p));
          const shuffled = [...recs].sort(() => (seed % 2 === 0 ? 1 : -1));
          const a = await buildBatch(recs);
          const b = await buildBatch(shuffled);
          if (a.root !== b.root) return false;
          const back = parseBatchJsonl(a.jsonl);
          if ((await buildBatch(back)).root !== a.root) return false;
          for (const e of a.entries) {
            const leaf = await leafHash(new TextEncoder().encode(e.line));
            if (Buffer.from(leaf).toString("hex") !== e.leafHash) return false;
            if (!(await verifyProof(fromHex(e.leafHash), a.proofs.get(e.id) ?? [], a.root))) return false;
          }
          return true;
        },
      ),
      { numRuns: 40 },
    );
  });
});

describe("parseBatchJsonl", () => {
  it("rejects non-canonical lines and a missing final newline", async () => {
    const built = await buildBatch([pred(addr(1), 24)]);
    const text = new TextDecoder().decode(built.jsonl);
    expect(() => parseBatchJsonl(text.trimEnd())).toThrow(/newline/);
    expect(() => parseBatchJsonl(`${JSON.stringify(JSON.parse(text), null, 1).replace(/\n/g, "")}\n`)).toThrow(
      /canonical/,
    );
    expect(() => parseBatchJsonl("{bad\n")).toThrow(/JSON/);
    expect(parseBatchJsonl(text)).toHaveLength(1);
  });
});

describe("resolve batch helpers", () => {
  it("commitBatchesHash is order- and duplicate-insensitive", async () => {
    const h = await commitBatchesHash(["c-2", "c-1", "c-2"]);
    expect(h).toBe(await commitBatchesHash(["c-1", "c-2"]));
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).toBe(createHash("sha256").update('["c-1","c-2"]').digest("hex"));
  });

  it("Brier excludes unresolvable rows and needs every resolved prediction", () => {
    const pid = (i: number) => predictionId("c-1", addr(i), 72);
    const mk = (i: number, status: "dead" | "alive" | "unresolvable") =>
      buildOutcomeRecord({
        predictionId: pid(i),
        status,
        reason: status === "unresolvable" ? "reserve" : null,
        deathTime: status === "dead" ? 10 : null,
        deathReason: status === "dead" ? "price" : null,
        endPrice: 1,
        endPriceRatio: 1,
        endReserveUsd: null,
        tailVolumeUsd: null,
        reserveObservedAt: null,
      });
    const ps = new Map([
      [pid(1), 0.8],
      [pid(2), 0.3],
    ]);
    const r = resolveBatchBrier([mk(1, "dead"), mk(2, "alive"), mk(3, "unresolvable")], ps);
    expect(r.scored).toBe(2);
    expect(r.brier).toBeCloseTo((0.04 + 0.09) / 2, 12);
    expect(formatBrier(r.brier)).toBe("0.0650");
    expect(formatBrier(brierScore([]))).toBe("NaN");
    expect(() => resolveBatchBrier([mk(4, "dead")], ps)).toThrow(RangeError);
  });
});

describe("compareUtf8", () => {
  const ref = (a: string, b: string) => {
    const ea = new TextEncoder().encode(a);
    const eb = new TextEncoder().encode(b);
    for (let i = 0; i < Math.min(ea.length, eb.length); i++) {
      const d = (ea[i] as number) - (eb[i] as number);
      if (d !== 0) return Math.sign(d);
    }
    return Math.sign(ea.length - eb.length);
  };
  it("has the sign of the UTF-8 byte comparison (fast path and surrogates)", () => {
    const s = fc.string({ unit: "binary", maxLength: 12 });
    fc.assert(
      fc.property(s, s, (a, b) => Math.sign(compareUtf8(a, b)) === ref(a, b)),
      { numRuns: 5000 },
    );
    fc.assert(fc.property(s, s, s, (p, a, b) => Math.sign(compareUtf8(p + a, p + b)) === ref(p + a, p + b)));
    expect(Math.sign(compareUtf8("￿", "\u{10000}"))).toBe(-1); // code units would say +1
    expect(compareUtf8("abc", "abc")).toBe(0);
  });
});
