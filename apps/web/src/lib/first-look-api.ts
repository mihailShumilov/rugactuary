import { FirstLookResponse } from "@rug-actuary/core";
import { queryOptions } from "@tanstack/react-query";
import { ApiError, getJson } from "./token-api";

/** Minimum time between first-look fetches: the Worker and the engine keep an answer for 60 s anyway. */
export const FIRST_LOOK_MIN_REFRESH_MS = 60_000;

/**
 * First look (not committed). Fetched once, refreshed only by the user's button (no polling, no refetch on focus):
 * each miss can spend a CoinGecko credit. No retries for API answers (404 / 429 / 503 "budget" are answers).
 */
export const firstLookQuery = (mint: string) =>
  queryOptions({
    queryKey: ["first-look", mint],
    queryFn: () => getJson(`/api/token/${encodeURIComponent(mint)}/first-look`, FirstLookResponse),
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: (failures, err) => !(err instanceof ApiError) && failures < 1,
  });
