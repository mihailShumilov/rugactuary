import { describe, expect, it } from "vitest";
import { cacheKey, canonicalQuery } from "./cache-key";

describe("cacheKey", () => {
  it("is independent of param order and ignores undefined", async () => {
    const a = await cacheKey("GET", "/onchain/pools/megafilter", { page: 1, networks: "solana", x: undefined });
    const b = await cacheKey("get", "/onchain/pools/megafilter", { networks: "solana", page: 1 });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it("differs when params differ", async () => {
    const a = await cacheKey("GET", "/p", { page: 1 });
    const b = await cacheKey("GET", "/p", { page: 2 });
    expect(a).not.toBe(b);
  });

  it("builds a sorted query", () => {
    expect(canonicalQuery({ b: 2, a: "x y" })).toBe("a=x%20y&b=2");
  });
});
