import { describe, expect, it } from "vitest";
import { cleanTokenLabel, TOKEN_NAME_MAX, TOKEN_SYMBOL_MAX, tokenLabelsFromIncluded } from "./token-label";

describe("cleanTokenLabel", () => {
  it("keeps ordinary labels", () => {
    expect(cleanTokenLabel("MEOW", 16)).toBe("MEOW");
    expect(cleanTokenLabel("  Dog  wif\nhat ", 48)).toBe("Dog wif hat");
    expect(cleanTokenLabel("猫币 🐱", 16)).toBe("猫币 🐱");
  });
  it("strips bidi overrides, zero-width and control characters", () => {
    expect(cleanTokenLabel("US‮DC", 16)).toBe("USDC");
    expect(cleanTokenLabel("SO​L\u0000", 16)).toBe("SOL");
  });
  it("returns null for non-strings and empty results", () => {
    expect(cleanTokenLabel(null, 16)).toBeNull();
    expect(cleanTokenLabel(42, 16)).toBeNull();
    expect(cleanTokenLabel("​ ‮", 16)).toBeNull();
  });
  it("caps the length in UTF-16 units (zod's .max) with an ellipsis, astral characters included", () => {
    for (const max of [TOKEN_SYMBOL_MAX, TOKEN_NAME_MAX]) {
      const out = cleanTokenLabel("🐱".repeat(max), max);
      expect(out?.length).toBeLessThanOrEqual(max);
      expect(out?.endsWith("…")).toBe(true);
      expect(cleanTokenLabel("a".repeat(max), max)).toBe("a".repeat(max));
    }
  });
  it("drops a leading $, invisible fillers, and Zalgo stacks", () => {
    expect(cleanTokenLabel("$$MEOW", 16)).toBe("MEOW");
    expect(cleanTokenLabel("\u3164\u2800", 16)).toBeNull();
    expect(cleanTokenLabel("A\u3164B", 16)).toBe("AB");
    expect(cleanTokenLabel("x\u0301\u0302\u0303\u0304", 16)).toBe("x\u0301\u0302");
  });
});

describe("tokenLabelsFromIncluded", () => {
  it("maps token entries by address and skips the rest", () => {
    const m = tokenLabelsFromIncluded([
      { id: "solana_A", type: "token", attributes: { address: "A", name: "Meow Coin", symbol: "MEOW" } },
      { id: "solana_B", type: "token", attributes: { address: "B", name: "", symbol: "​" } },
      { id: "x", type: "dex", attributes: { address: "C", name: "Raydium" } },
      null,
      "junk",
    ]);
    expect(m.get("A")).toEqual({ name: "Meow Coin", symbol: "MEOW" });
    expect(m.has("B")).toBe(false);
    expect(m.has("C")).toBe(false);
  });
  it("tolerates a missing or odd included", () => {
    expect(tokenLabelsFromIncluded(undefined).size).toBe(0);
    expect(tokenLabelsFromIncluded({}).size).toBe(0);
  });
});
