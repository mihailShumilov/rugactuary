import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  formatFeePct,
  formatPct1,
  formatPctInt,
  formatPDeath,
  formatPDeathCard,
  formatUsd,
  shortAddress,
} from "./format";

describe("formatUsd", () => {
  it.each([
    [0, "$0"],
    [73.4, "$73"],
    [1234, "$1,234"],
    [9_999, "$9,999"],
    [12_345, "$12.3k"],
    [25_000, "$25k"],
    [1_250_000, "$1.3M"],
    [-50, "−$50"],
  ])("%d → %s", (v, out) => expect(formatUsd(v)).toBe(out));

  it("never throws on any double", () => {
    fc.assert(fc.property(fc.double(), (v) => typeof formatUsd(v) === "string"));
  });
});

describe("percent", () => {
  it("hero is an integer percent clamped to [0,100]", () => {
    expect(formatPctInt(0.741)).toBe("74%");
    expect(formatPctInt(1.2)).toBe("100%");
    expect(formatPDeath(0.999)).toBe("≥98%");
    expect(formatPDeath(0.98)).toBe("≥98%");
    expect(formatPDeath(0.833)).toBe("83%");
    expect(formatPDeath(0.2)).toBe("20%");
    expect(formatPDeath(0.02)).toBe("≤2%");
    expect(formatPDeath(0.001)).toBe("≤2%");
    expect(formatPDeath(Number.NaN)).toBe("—");
    expect(formatPctInt(-0.1)).toBe("0%");
  });
  it("tables use one decimal", () => expect(formatPct1(0.7412)).toBe("74.1%"));
});

describe("formatFeePct", () => {
  it("keeps fee precision: PumpSwap 0.25% is not shown as 0.3%", () => {
    expect(formatFeePct(0.0025)).toBe("0.25%");
    expect(formatFeePct(0.003)).toBe("0.3%");
    expect(formatFeePct(0.01)).toBe("1%");
    expect(formatFeePct(0)).toBe("0%");
    expect(formatFeePct(0.0005)).toBe("0.05%");
    expect(formatFeePct(Number.NaN)).toBe("—");
  });
});

describe("shortAddress", () => {
  it("shortens base58 addresses", () => {
    expect(shortAddress("So11111111111111111111111111111111111111112")).toBe("So11…1112");
  });
  it("leaves short strings alone", () => expect(shortAddress("abc")).toBe("abc"));
});

describe("formatHours", () => {
  it("rounds to one decimal and drops .0", async () => {
    const { formatHours } = await import("./format");
    expect(formatHours(11.211388888888889)).toBe("11.2");
    expect(formatHours(24)).toBe("24");
    expect(formatHours(72.0000001)).toBe("72");
    expect(formatHours(Number.NaN)).toBe("—");
  });
});

describe("formatPDeathCard", () => {
  it("avoids the ≥ / ≤ glyphs and keeps the ranges", () => {
    expect(formatPDeathCard(0.999)).toBe("98%+");
    expect(formatPDeathCard(0.01)).toBe("0–2%");
    expect(formatPDeathCard(0.5)).toBe(formatPDeath(0.5));
    for (const p of [0, 0.02, 0.3, 0.97, 0.98, 1]) expect(formatPDeathCard(p)).not.toMatch(/[≥≤]/);
  });
});
