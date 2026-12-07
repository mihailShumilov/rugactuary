import { MarketsResponse } from "@rug-actuary/core";
import { infiniteQueryOptions } from "@tanstack/react-query";
import { getJson } from "./token-api";

export type MarketState = "open" | "resolved";
/** Head filter: null = every horizon. */
export type MarketHead = 24 | 72 | 168 | null;

export const MARKETS_PAGE = 20;

export function marketsUrl(state: MarketState, head: MarketHead, cursor: string | null): string {
  const p = new URLSearchParams({ state, limit: String(MARKETS_PAGE) });
  if (head !== null) p.set("h", String(head));
  if (cursor) p.set("cursor", cursor);
  return `/api/markets?${p.toString()}`;
}

export const marketsQuery = (state: MarketState, head: MarketHead) =>
  infiniteQueryOptions({
    queryKey: ["markets", state, head],
    queryFn: ({ pageParam }) => getJson(marketsUrl(state, head, pageParam), MarketsResponse),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor,
    staleTime: 60_000,
  });
