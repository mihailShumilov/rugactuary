import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "./hash";
import { canonicalize, JcsError, roundFloats } from "./jcs";

describe("JCS (RFC 8785)", () => {
  it("matches the RFC 8785 §3.2.2 example", () => {
    const input = JSON.parse(
      '{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],"string":"\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/","literals":[null,true,false]}',
    );
    expect(canonicalize(input)).toBe(
      '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}',
    );
  });

  it("sorts keys by UTF-16 code units (RFC 8785 §3.2.3)", () => {
    const input = {
      "€": "Euro Sign",
      "\r": "Carriage Return",
      דּ: "Hebrew Letter Dalet With Dagesh",
      "1": "One",
      "😀": "Emoji: Grinning Face",
      "\u0080": "Control",
      ö: "Latin Small Letter O With Diaeresis",
    };
    // JSON.parse would move the integer-like key "1" first, so read the order from the string itself.
    const values = [...canonicalize(input).matchAll(/:"([^"]*)"/g)].map((m) => m[1]);
    expect(values).toEqual([
      "Carriage Return",
      "One",
      "Control",
      "Latin Small Letter O With Diaeresis",
      "Euro Sign",
      "Emoji: Grinning Face",
      "Hebrew Letter Dalet With Dagesh",
    ]);
  });

  it("rejects non-finite numbers and undefined", () => {
    expect(() => canonicalize({ a: Number.NaN })).toThrow(JcsError);
    expect(() => canonicalize({ a: undefined })).toThrow(JcsError);
    expect(() => canonicalize([1n])).toThrow(JcsError);
  });

  it("is a fixed point: canonicalize(parse(c)) === c", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (v) => {
        const c = canonicalize(JSON.parse(JSON.stringify(v)));
        return canonicalize(JSON.parse(c)) === c;
      }),
    );
  });

  it("is independent of key insertion order", () => {
    expect(canonicalize({ b: 1, a: { d: 2, c: 3 } })).toBe(canonicalize({ a: { c: 3, d: 2 }, b: 1 }));
  });
});

describe("roundFloats", () => {
  it("rounds non-integers to 6 dp and keeps integers", () => {
    expect(roundFloats({ p: 0.7410004, n: 12, a: [1.23456789, -0.0000001] })).toEqual({
      p: 0.741,
      n: 12,
      a: [1.234568, 0],
    });
  });
});
describe("JCS vectors shared with ml/ (Python JCS parity)", () => {
  it("core still produces every committed canonical form and sha256", async () => {
    const data = JSON.parse(readFileSync(new URL("../fixtures/jcs-vectors.json", import.meta.url), "utf8")) as {
      vectors: { input: string; canonical: string; sha256: string }[];
    };
    expect(data.vectors.length).toBeGreaterThan(700);
    for (const v of data.vectors) {
      const c = canonicalize(JSON.parse(v.input));
      expect(c).toBe(v.canonical);
      expect(await sha256Hex(c)).toBe(v.sha256);
    }
  });
});
