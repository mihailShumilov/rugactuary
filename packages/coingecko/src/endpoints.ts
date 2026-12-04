import { z } from "zod";

/** Endpoint registry (BUILD_SPEC §6.2). Path params are separate from query params. */
/** Solana base58 address (32–44 chars, no 0 O I l). Also keeps path params free of `/`, `?`, `#`, `..`. */
export const B58 = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, "base58 address");
const addr = B58;
const q = {
  page: z.number().int().positive().optional(),
  include: z.string().optional(),
  cursor: z.string().optional(),
};

type Def<P extends z.ZodObject> = {
  params: P;
  path: (p: z.infer<P>) => string;
  /** Keys of `params` that go in the path, not the query string. */
  pathKeys: readonly (keyof z.infer<P>)[];
  ttlSeconds: number;
};

function def<P extends z.ZodObject>(d: Def<P>): Def<P> {
  return d;
}

export const ENDPOINTS = {
  key: def({ params: z.object({}), path: () => "/key", pathKeys: [], ttlSeconds: 0 }),
  dexesList: def({
    params: z.object({ page: q.page }),
    path: () => "/onchain/networks/solana/dexes",
    pathKeys: [],
    ttlSeconds: 86_400,
  }),
  megafilterPools: def({
    params: z
      .object({
        networks: z.string().default("solana"),
        dexes: z.string().optional(),
        sort: z.string().optional(),
        page: q.page,
        include: q.include,
        quote_token_preset: z.literal("rwa_stock").optional(),
        quote_token_addresses: z.string().optional(),
        pool_created_hour_min: z.number().nonnegative().optional(),
        pool_created_hour_max: z.number().nonnegative().optional(),
        reserve_in_usd_min: z.number().nonnegative().optional(),
        reserve_in_usd_max: z.number().nonnegative().optional(),
        h24_volume_usd_min: z.number().nonnegative().optional(),
        h24_volume_usd_max: z.number().nonnegative().optional(),
        tx_count_min: z.number().int().nonnegative().optional(),
        tx_count_max: z.number().int().nonnegative().optional(),
        tx_count_duration: z.enum(["5m", "1h", "6h", "24h"]).optional(),
      })
      .strict(),
    path: () => "/onchain/pools/megafilter",
    pathKeys: [],
    ttlSeconds: 60,
  }),
  poolsMulti: def({
    params: z.object({
      addresses: z.array(addr).min(1).max(50),
      include: q.include,
      include_volume_breakdown: z.boolean().optional(),
    }),
    path: (p) => `/onchain/networks/solana/pools/multi/${p.addresses.join(",")}`,
    pathKeys: ["addresses"],
    ttlSeconds: 60,
  }),
  pool: def({
    params: z.object({ address: addr, include: q.include, include_volume_breakdown: z.boolean().optional() }),
    path: (p) => `/onchain/networks/solana/pools/${p.address}`,
    pathKeys: ["address"],
    ttlSeconds: 60,
  }),
  tokenInfo: def({
    params: z.object({ mint: addr }),
    path: (p) => `/onchain/networks/solana/tokens/${p.mint}/info`,
    pathKeys: ["mint"],
    ttlSeconds: 600,
  }),
  tokenTopPools: def({
    params: z.object({ mint: addr, page: q.page, include: q.include }),
    path: (p) => `/onchain/networks/solana/tokens/${p.mint}/pools`,
    pathKeys: ["mint"],
    ttlSeconds: 300,
  }),
  poolTradesRange: def({
    params: z.object({
      address: addr,
      from: z.union([z.string(), z.number()]),
      to: z.union([z.string(), z.number()]),
      include_anomalous: z.boolean().optional(),
      per_page: z.number().int().min(1).max(300).optional(),
      cursor: q.cursor,
      token: z.string().optional(),
      trade_volume_in_usd_greater_than: z.number().nonnegative().optional(),
    }),
    path: (p) => `/onchain/networks/solana/pools/${p.address}/trades/range`,
    pathKeys: ["address"],
    ttlSeconds: 0,
  }),
  poolTrades: def({
    params: z.object({ address: addr, trading_period: z.string().optional(), token: z.string().optional() }),
    path: (p) => `/onchain/networks/solana/pools/${p.address}/trades`,
    pathKeys: ["address"],
    ttlSeconds: 30,
  }),
  poolOhlcv: def({
    params: z.object({
      address: addr,
      timeframe: z.enum(["minute", "hour", "day"]),
      aggregate: z.number().int().positive().optional(),
      before_timestamp: z.number().int().positive().optional(),
      limit: z.number().int().min(1).max(1000).optional(),
      currency: z.enum(["usd", "token"]).optional(),
      token: z.string().optional(),
      include_empty_intervals: z.boolean().optional(),
    }),
    path: (p) => `/onchain/networks/solana/pools/${p.address}/ohlcv/${p.timeframe}`,
    pathKeys: ["address", "timeframe"],
    ttlSeconds: 0,
  }),
  liquidityEvents: def({
    params: z.object({
      address: addr,
      kind: z.enum(["add", "remove"]).optional(),
      cursor: q.cursor,
      per_page: z.number().int().min(1).max(50).optional(),
      volume_in_usd_greater_than: z.number().positive().optional(),
    }),
    path: (p) => `/onchain/networks/solana/pools/${p.address}/liquidity_events`,
    pathKeys: ["address"],
    ttlSeconds: 300,
  }),
  topHolders: def({
    params: z.object({ mint: addr, include_pnl_details: z.boolean().optional(), holders: z.string().optional() }),
    path: (p) => `/onchain/networks/solana/tokens/${p.mint}/top_holders`,
    pathKeys: ["mint"],
    ttlSeconds: 600,
  }),
  holdersChart: def({
    params: z.object({ mint: addr, days: z.string().optional() }),
    path: (p) => `/onchain/networks/solana/tokens/${p.mint}/holders_chart`,
    pathKeys: ["mint"],
    ttlSeconds: 600,
  }),
  walletBalances: def({
    params: z.object({
      address: addr,
      networks: z.string().default("solana"),
      sort: z.enum(["value_usd_desc", "value_usd_asc"]).optional(),
      token_type: z.enum(["native", "non_native"]).optional(),
      value_usd_min: z.number().nonnegative().optional(),
      reserve_in_usd_min: z.number().nonnegative().optional(),
      page: z.number().int().positive().optional(),
      per_page: z.number().int().min(1).max(100).optional(),
    }),
    path: (p) => `/onchain/wallets/${p.address}/balances`,
    pathKeys: ["address"],
    ttlSeconds: 60,
  }),
  walletTrades: def({
    params: z.object({ address: addr }),
    path: (p) => `/onchain/networks/solana/wallets/${p.address}/trades`,
    pathKeys: ["address"],
    ttlSeconds: 300,
  }),
  simplePriceSol: def({
    params: z.object({ ids: z.literal("solana").default("solana"), vs_currencies: z.literal("usd").default("usd") }),
    path: () => "/simple/price",
    pathKeys: [],
    ttlSeconds: 30,
  }),
  onchainTokenPrice: def({
    params: z.object({ mints: z.array(addr).min(1).max(100), include_inactive_source: z.boolean().optional() }),
    path: (p) => `/onchain/simple/networks/solana/token_price/${p.mints.join(",")}`,
    pathKeys: ["mints"],
    ttlSeconds: 60,
  }),
} as const;

export type EndpointName = keyof typeof ENDPOINTS;
export type EndpointParams<N extends EndpointName> = z.input<(typeof ENDPOINTS)[N]["params"]>;
export const ENDPOINT_NAMES = Object.keys(ENDPOINTS) as EndpointName[];
