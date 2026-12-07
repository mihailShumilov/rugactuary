import { MarketsResponse } from "@rug-actuary/core";
import { infiniteQueryOptions } from "@tanstack/react-query";
import { getJson } from "./token-api";

export type MarketState = "open" | "resolved";
/** Head filter: null = every horizon. */
export type MarketHead = 24 | 72 | 168 | null;

/** Pool-age filter: only questions asked at least this many hours after the pool was created; null = all. */
export type MarketMinOffset = 6 | 24 | null;

export const MARKETS_PAGE = 20;

export function marketsUrl(
  state: MarketState,
  head: MarketHead,
  cursor: string | null,
  minOffsetH: MarketMinOffset = null,
): string {
  const p = new URLSearchParams({ state, limit: String(MARKETS_PAGE) });
  if (head !== null) p.set("h", String(head));
  if (minOffsetH !== null) p.set("min_offset_h", String(minOffsetH));
  if (cursor) p.set("cursor", cursor);
  return `/api/markets?${p.toString()}`;
}

export const marketsQuery = (state: MarketState, head: MarketHead, minOffsetH: MarketMinOffset = null) =>
  infiniteQueryOptions({
    queryKey: ["markets", state, head, minOffsetH],
    queryFn: ({ pageParam }) => getJson(marketsUrl(state, head, pageParam, minOffsetH), MarketsResponse),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor,
    staleTime: 60_000,
  });
