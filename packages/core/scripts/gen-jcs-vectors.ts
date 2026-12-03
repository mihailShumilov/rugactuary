/**
 * Writes packages/core/fixtures/jcs-vectors.json: inputs (as JSON text) with core's canonical form and sha256.
 * ml/tests checks that the Python JCS (ml/src/rugml/jcs.py) reproduces every vector; core's jcs.test.ts checks
 * that core still does. Deterministic (fixed PRNG seed).
 *
 *   pnpm exec tsx packages/core/scripts/gen-jcs-vectors.ts
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../src/hash";
import { canonicalize } from "../src/jcs";

let state = 20261203n;
/** splitmix64 → uint64 */
function next(): bigint {
  state = (state + 0x9e3779b97f4a7c15n) & 0xffffffffffffffffn;
  let z = state;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & 0xffffffffffffffffn;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & 0xffffffffffffffffn;
  return z ^ (z >> 31n);
}
const u01 = () => Number(next() >> 11n) / 2 ** 53;
/** Any finite double from random bits. */
function anyDouble(): number {
  const buf = new DataView(new ArrayBuffer(8));
  for (;;) {
    buf.setBigUint64(0, next());
    const x = buf.getFloat64(0);
    if (Number.isFinite(x)) return x;
  }
}

const numbers: number[] = [
  0,
  -0,
  1,
  -1,
  0.1,
  0.5,
  1e-7,
  1e-6,
  1.5e-7,
  123456789012345680000,
  1e21,
  1e20,
  9007199254740991,
  9007199254740992,
  5e-324,
  1.7976931348623157e308,
  2.2250738585072014e-308,
  0.000001,
  0.0000012345,
  1234.5678,
  1e300,
  -1e-300,
  1.0000000180025095e-35,
  0.30000000000000004,
  100,
  1e2,
  12e20,
  0.1 + 0.2,
];
for (let i = 0; i < 300; i++) numbers.push(anyDouble());
for (let i = 0; i < 300; i++) numbers.push((u01() - 0.5) * 10 ** Math.floor(u01() * 40 - 20));
for (let i = 0; i < 100; i++) numbers.push(Math.round(u01() * 1e6) / 1e6);

const strings = [
  "",
  "a",
  "\u0000\u0001\u001f\u007f",
  'quote " backslash \\ slash /',
  "\b\f\n\r\t",
  "€ ü 日本",
  "😀",
  "",
  "￿",
  "  ",
];

const vectors: unknown[] = [
  ...numbers,
  ...strings,
  { b: 1, a: 2, "😀": 3, "￿": 4, "": 5, A: 6, aa: 7, "": 8 },
  { nested: { z: [1, 2.5, { y: null, x: true }], a: false }, arr: [] },
  [numbers.slice(0, 50), strings],
];

const out = vectors.map((v) => {
  const c = canonicalize(v);
  return { input: JSON.stringify(v), canonical: c };
});
const withSha = await Promise.all(out.map(async (o) => ({ ...o, sha256: await sha256Hex(o.canonical) })));
writeFileSync(
  join(import.meta.dirname, "..", "fixtures", "jcs-vectors.json"),
  `${JSON.stringify({ format: "rug-actuary-jcs-vectors/v1", vectors: withSha }, null, 1)}\n`,
);
console.log(`wrote ${withSha.length} vectors`);
