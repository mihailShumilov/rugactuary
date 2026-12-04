import { WalletHoldingsResult } from "@rug-actuary/core";
import { describe, expect, it } from "vitest";
import { holdingsOf } from "../src/wallet/rpc";

// Trimmed live walletBalances body (4 Dec 2026, docs/decisions/data/wallet-endpoints.md).
const body = {
  data: {
    id: "x",
    type: "wallet_balance",
    attributes: {
      wallet_address: "Ed8CkzhNCwmP8SsU9DdvPyD5fKRsjGVGgvBoCtqkin1X",
      total_value_usd: "5.36",
      total_holdings: 2,
      balances: [
        {
          network: "solana",
          address: "9D45aLoVt6eVoRq7119kKp28Msg7AQh8E7T7VRZJpump",
          token_type: "spl",
          name: "QEPE",
          symbol: "QEPE",
          decimals: 6,
          coingecko_coin_id: null,
          balance_raw: "2424542347",
          balance: "2424.542347",
          price_usd: "0.001932073237",
          value_usd: "4.68439338061187",
          h24_price_change_percentage: "681.8324768837",
          total_reserve_in_usd: "51540.67",
        },
        {
          network: "solana",
          address: "11111111111111111111111111111111",
          token_type: "native",
          symbol: "SOL",
          decimals: 9,
          balance_raw: "10000000",
          balance: "0.01",
          price_usd: "67.7209615125",
          value_usd: "0.677209615125",
        },
        { network: "solana", address: "not-base58!", token_type: "spl", symbol: "BAD", price_usd: null, value_usd: "" },
      ],
    },
  },
};

describe("walletBalances parsing", () => {
  it("keeps SPL holdings with numeric USD values, drops native SOL and bad addresses", () => {
    const out = holdingsOf(body);
    expect(out).toEqual({
      total: 2,
      holdings: [
        {
          mint: "9D45aLoVt6eVoRq7119kKp28Msg7AQh8E7T7VRZJpump",
          symbol: "QEPE",
          name: "QEPE",
          value_usd: 4.68439338061187,
          price_usd: 0.001932073237,
        },
      ],
    });
    // the RPC answer built from it satisfies the shared contract
    expect(
      WalletHoldingsResult.safeParse({ ok: true, fetched_at: 1, total_holdings: 2, holdings: out?.holdings }).success,
    ).toBe(true);
  });

  it("returns null for a body that is not a wallet balance", () => {
    expect(holdingsOf({ data: [] })).toBeNull();
    expect(holdingsOf(null)).toBeNull();
  });
});
