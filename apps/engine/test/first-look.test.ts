import { FirstLookSnapshot } from "@rug-actuary/core";
import { describe, expect, it } from "vitest";
import { CATEGORY_DAY_CAP } from "../src/gate/coingecko-gate";
import { cachedFirstLook, cleanSymbol, FIRST_LOOK_TTL_S, rememberFirstLook, topPoolsOf } from "../src/wallet/rpc";

const MINT = "9D45aLoVt6eVoRq7119kKp28Msg7AQh8E7T7VRZJpump";
const SOL = "So11111111111111111111111111111111111111112";

// Shape per the CoinGecko docs for GET /onchain/networks/{network}/tokens/{token_address}/pools (GeckoTerminal pool
// resources with `include=quote_token`); values invented. Not a recorded live body.
const item = (address: string, dex: string, base: string, extra: Record<string, unknown> = {}) => ({
  id: `solana_${address}`,
  type: "pool",
  attributes: {
    address,
    name: "QEPE / SOL",
    pool_created_at: "2026-12-07T09:30:00Z",
    base_token_price_usd: "0.001932",
    token_price_usd: "0.001932",
    reserve_in_usd: "41234.5",
    volume_usd: { m5: "10", h1: "52000.1", h6: "61000", h24: "61000" },
    transactions: {
      m5: { buys: 1, sells: 2, buyers: 1, sellers: 2 },
      h1: { buys: 100, sells: 80, buyers: 60, sellers: 50 },
      h6: { buys: 120, sells: 90, buyers: 70, sellers: 55 },
    },
    ...extra,
  },
  relationships: {
    base_token: { data: { id: `solana_${base}`, type: "token" } },
    quote_token: { data: { id: `solana_${SOL}`, type: "token" } },
    dex: { data: { id: dex, type: "dex" } },
  },
});
const body = {
  data: [
    item("2RYivmd6dVWV446RGksBMFWX4CJgonkUWeZd5s3k1nFc", "pumpswap", MINT),
    item("H7ZzaNg9skcjn6VnUQApg66hXAfEzP2fZqaV8Z34LzV8", "raydium", SOL), // mint is the quote here: skipped
    { id: "junk", attributes: { address: "nope" } },
    item("A9i4w7jrRNaaeBR86GwaSZqPYgEGeF4Gn7Sgd5VwmUmk", "pump-fun", MINT, {
      reserve_in_usd: null,
      transactions: {},
      volume_usd: {},
    }),
  ],
  included: [{ id: `solana_${SOL}`, type: "token", attributes: { address: SOL, symbol: "SOL", name: "Wrapped SOL" } }],
};

describe("tokenTopPools parsing (first look)", () => {
  it("keeps pools whose base token is the mint, in order, with numbers and the quote symbol", () => {
    const pools = topPoolsOf(body, MINT);
    expect(pools).toEqual([
      {
        address: "2RYivmd6dVWV446RGksBMFWX4CJgonkUWeZd5s3k1nFc",
        dex: "pumpswap",
        quote_mint: SOL,
        quote_symbol: "SOL",
        created_at: Date.parse("2026-12-07T09:30:00Z") / 1000,
        reserve_usd: 41234.5,
        price_usd: 0.001932,
        tx_h1: 180,
        tx_h6: 210,
        vol_h1_usd: 52000.1,
        vol_h6_usd: 61000,
      },
      expect.objectContaining({ dex: "pump-fun", reserve_usd: null, tx_h1: null, tx_h6: null, vol_h6_usd: null }),
    ]);
    expect(FirstLookSnapshot.safeParse({ ok: true, fetched_at: 1, pools }).success).toBe(true);
  });

  it("an empty list is no pools; a non-list body is null", () => {
    expect(topPoolsOf({ data: [] }, MINT)).toEqual([]);
    expect(topPoolsOf({ data: { id: "x" } }, MINT)).toBeNull();
    expect(topPoolsOf(null, MINT)).toBeNull();
  });

  it("caches an answer per mint for 60 s", () => {
    const v = { ok: false as const, reason: "not_found" as const };
    rememberFirstLook(MINT, 1000, v);
    expect(cachedFirstLook(MINT, 1000 + FIRST_LOOK_TTL_S - 1)).toEqual(v);
    expect(cachedFirstLook(MINT, 1000 + FIRST_LOOK_TTL_S)).toBeNull();
    expect(cachedFirstLook(SOL, 1000)).toBeNull();
  });
});

describe("first look hardening (security review 7 Dec)", () => {
  it("strips control, format and bidi characters from the display symbol", () => {
    expect(cleanSymbol("SOL")).toBe("SOL");
    expect(cleanSymbol("\u202eLOS")).toBe("LOS");
    expect(cleanSymbol("S\u200bO\u0000L")).toBe("SOL");
    expect(cleanSymbol("\u2066\u2069")).toBeNull();
    expect(cleanSymbol("x".repeat(50))).toHaveLength(32);
  });

  it("first looks have their own day cap, separate from the wallet view's ui cap", () => {
    expect(CATEGORY_DAY_CAP.ui_first_look).toBe(600);
    expect(CATEGORY_DAY_CAP.ui).toBe(2000);
  });
});
