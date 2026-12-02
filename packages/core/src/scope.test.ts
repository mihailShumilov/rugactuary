import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  checkScope,
  isMajor,
  MIN_RESERVE_USD,
  MIN_TRADES_6H,
  quoteKindOf,
  type ScopeInput,
  USDC_MINT,
  WSOL_MINT,
} from "./scope";

const ok: ScopeInput = {
  dex: "pumpswap",
  quote: "SOL",
  baseMint: "BaseMint111111111111111111111111111111111pump",
  createdAt: 1_000_000,
  t0: 1_000_000 + 6 * 3600,
  trades6h: 20,
  reserveT0: 25_000,
  priceT0: 1e-7,
};

describe("scope (protocol §2)", () => {
  it("accepts a pool that meets every item at the thresholds", () => {
    expect(checkScope(ok)).toEqual({ inScope: true, reason: null });
    expect(checkScope({ ...ok, dex: "meteora-damm-v2", quote: "RWA_STOCK" }).inScope).toBe(true);
    expect(checkScope({ ...ok, t0: ok.createdAt + 3600 }).inScope).toBe(true);
    expect(checkScope({ ...ok, t0: ok.createdAt + 7 * 86400 }).inScope).toBe(true);
  });

  it("reports the first failing item in protocol order", () => {
    expect(checkScope({ ...ok, dex: "raydium" }).reason).toBe("dex");
    expect(checkScope({ ...ok, quote: "OTHER" }).reason).toBe("quote");
    expect(checkScope({ ...ok, t0: ok.createdAt + 3599 }).reason).toBe("age");
    expect(checkScope({ ...ok, t0: ok.createdAt + 7 * 86400 + 1 }).reason).toBe("age");
    expect(checkScope({ ...ok, trades6h: MIN_TRADES_6H - 1 }).reason).toBe("activity");
    expect(checkScope({ ...ok, reserveT0: MIN_RESERVE_USD - 0.01 }).reason).toBe("reserve");
    expect(checkScope({ ...ok, reserveT0: null }).reason).toBe("reserve");
    expect(checkScope({ ...ok, baseMint: WSOL_MINT }).reason).toBe("major");
    expect(checkScope({ ...ok, priceT0: null }).reason).toBe("no_price");
    expect(checkScope({ ...ok, dex: "raydium", priceT0: null }).reason).toBe("dex");
  });

  it("classifies quotes by mint and preset", () => {
    expect(quoteKindOf(WSOL_MINT, false)).toBe("SOL");
    expect(quoteKindOf(USDC_MINT, true)).toBe("USDC");
    expect(quoteKindOf("Stock111", true)).toBe("RWA_STOCK");
    expect(quoteKindOf("Stock111", false)).toBe("OTHER");
    expect(isMajor(USDC_MINT)).toBe(true);
  });

  it("is monotone in reserve and activity (property)", () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 1e7, noNaN: true }), fc.integer({ min: 0, max: 1000 }), (r, n) => {
        const res = checkScope({ ...ok, reserveT0: r, trades6h: n });
        expect(res.inScope).toBe(r >= MIN_RESERVE_USD && n >= MIN_TRADES_6H);
      }),
    );
  });
});
