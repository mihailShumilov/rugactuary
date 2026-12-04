import { WalletResponse } from "@rug-actuary/core";
import { queryOptions } from "@tanstack/react-query";
import { ApiError, getJson } from "./token-api";

/**
 * Wallet view. POST with the address in the body: it never appears in a URL (page URLs go to analytics, request URLs
 * to platform logs). The Worker caches an answer for 60 s, so the client treats it as fresh for the same time. No retries:
 * 429 and 503 ("budget") are answers with a next step, and retrying would spend the per-IP allowance and the daily
 * CoinGecko budget for nothing.
 */
export const walletQuery = (address: string) =>
  queryOptions({
    queryKey: ["wallet", address],
    queryFn: () =>
      getJson("/api/wallet", WalletResponse, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address }),
      }),
    staleTime: 60_000,
    retry: (failures, err) => !(err instanceof ApiError) && failures < 1,
  });

/** Next step for each failure the wallet API documents. */
export function walletErrorHelp(err: unknown): { title: string; message: string; next: string } {
  if (err instanceof ApiError) {
    if (err.status === 400)
      return {
        title: "bad address",
        message: err.message,
        next: "paste a solana wallet address (32 to 44 characters).",
      };
    if (err.status === 429)
      return {
        title: "slow down a sec",
        message: err.message,
        next: "wallet lookups are limited to 10 per minute. wait about a minute, then try again.",
      };
    if (err.status === 503 && err.code === "replay")
      return {
        title: "wallet lookups are off",
        message: err.message,
        next: "the live data feed has ended, so wallets can't be read. token pages and the track record still work.",
      };
    if (err.status === 503 && err.code === "budget")
      return {
        title: "out of lookups for today",
        message: err.message,
        next: "today's CoinGecko lookups are used up. wallets work again after the daily reset; token pages still work.",
      };
    if (err.status === 503)
      return { title: "data source unavailable", message: err.message, next: "try again in a minute." };
    return { title: "something broke", message: err.message, next: "try again in a minute." };
  }
  return {
    title: "something broke",
    message: "we couldn't load this wallet.",
    next: "check your connection and try again.",
  };
}
