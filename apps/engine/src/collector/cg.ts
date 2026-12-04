/**
 * CoinGecko response contracts used by the forward collector (Zod at the boundary) and the client factory.
 * All calls go through packages/coingecko → CoinGeckoGate (golden rule 1).
 */
import { B58, type CoinGeckoClient, createCoinGeckoClient, type Gate, type RawStore } from "@rug-actuary/coingecko";
import type { LiquidityEvent, Trade } from "@rug-actuary/core";
import { z } from "zod";

/** Numeric strings ("123.4") or numbers → finite number | null. Anything else is a schema error. */
const NumOrNull = z
  .union([z.string(), z.number(), z.null()])
  .optional()
  .transform((v) => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  });
const Ts = z.string().transform((s, ctx) => {
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) {
    ctx.addIssue({ code: "custom", message: "bad timestamp" });
    return z.NEVER;
  }
  return Math.floor(ms / 1000);
});
/** `solana_<address>` → `<address>`. */
export const stripNetwork = (id: string) => id.replace(/^solana_/, "");
/** Relationship to a Solana token: `solana_<base58>`. */
const TokenRel = z.object({
  data: z.object({ id: z.string().refine((id) => B58.safeParse(stripNetwork(id)).success, "base58 token id") }),
});
/** CoinGecko dex id. */
export const DexId = z.string().regex(/^[a-z0-9-]{1,64}$/, "dex id");
const DexRel = z.object({ data: z.object({ id: DexId }) });

const TxCounts = z.object({ buys: z.number().int().nonnegative(), sells: z.number().int().nonnegative() });

export const MegafilterItem = z.object({
  attributes: z.object({
    address: B58,
    pool_created_at: Ts,
    reserve_in_usd: NumOrNull,
  }),
  relationships: z.object({ base_token: TokenRel, quote_token: TokenRel, dex: DexRel }),
});
export type MegafilterItem = z.infer<typeof MegafilterItem>;
export const ListBody = z.object({ data: z.array(z.unknown()) });

export const PoolsMultiItem = z.object({
  attributes: z.object({
    address: B58,
    base_token_price_usd: NumOrNull,
    reserve_in_usd: NumOrNull,
    locked_liquidity_percentage: NumOrNull,
    volume_usd: z.object({ h1: NumOrNull, h6: NumOrNull, h24: NumOrNull }).partial().optional(),
    transactions: z.object({ h1: TxCounts.optional(), h6: TxCounts.optional() }).optional(),
  }),
});
export type PoolsMultiItem = z.infer<typeof PoolsMultiItem>;

const TradeItem = z.object({
  id: z.string(),
  attributes: z.object({
    block_number: z.number().int(),
    block_timestamp: Ts,
    tx_from_address: z.string(),
    kind: z.enum(["buy", "sell"]),
    from_token_address: z.string(),
    to_token_address: z.string(),
    price_from_in_usd: NumOrNull,
    price_to_in_usd: NumOrNull,
    volume_in_usd: NumOrNull,
    is_anomalous: z.boolean().nullable().optional(),
  }),
});
export const TradesPage = z.object({
  data: z.array(TradeItem),
  meta: z.object({ next_cursor: z.string().nullable().optional() }).optional(),
});

export function toTrade(t: z.infer<typeof TradeItem>): Trade {
  const a = t.attributes;
  return {
    id: t.id,
    ts: a.block_timestamp,
    blockNumber: a.block_number,
    kind: a.kind,
    trader: a.tx_from_address,
    fromToken: a.from_token_address,
    toToken: a.to_token_address,
    priceFromUsd: a.price_from_in_usd,
    priceToUsd: a.price_to_in_usd,
    volumeUsd: a.volume_in_usd,
    anomalous: a.is_anomalous === true,
  };
}

export const LiquidityPage = z.object({
  data: z.array(
    z.object({
      attributes: z.object({
        block_timestamp: Ts,
        kind: z.string(), // unknown kinds are kept as "other" (counted in lp_events_n), never a failure
        volume_in_usd: NumOrNull,
      }),
    }),
  ),
  meta: z.object({ next_cursor: z.string().nullable().optional() }).optional(),
});
export const toLiquidityEvent = (e: z.infer<typeof LiquidityPage>["data"][number]): LiquidityEvent => ({
  ts: e.attributes.block_timestamp,
  kind: e.attributes.kind === "add" || e.attributes.kind === "remove" ? e.attributes.kind : "other",
  volumeUsd: e.attributes.volume_in_usd,
});

/** Array of unknowns filtered to its strings; null / absent → null. */
const StringList = z
  .array(z.unknown())
  .nullable()
  .optional()
  .transform((xs) => (xs ? xs.filter((x): x is string => typeof x === "string") : null));

export const TokenInfo = z.object({
  data: z.object({
    attributes: z.object({
      gt_score: NumOrNull,
      developer_address: z.string().nullable().optional(),
      // Tolerant: only these fields feed features (protocol §4 launchpad signals); odd shapes never fail the job.
      categories: StringList,
      gt_category_ids: StringList,
      // Absent for tokens outside a launchpad: zod 4 requires a bare z.unknown() key to be present.
      launchpad_details: z.unknown().optional(),
    }),
  }),
});
export type TokenInfo = z.infer<typeof TokenInfo>;

/** Thrown when a response does not match its contract (never coerced). */
export class ResponseSchemaError extends Error {
  override name = "ResponseSchemaError";
  constructor(
    readonly endpoint: string,
    readonly rawKey: string | null,
  ) {
    super(`unexpected ${endpoint} response${rawKey ? ` (raw: ${rawKey})` : ""}`);
  }
}

export function parseBody<T>(
  schema: z.ZodType<T>,
  endpoint: string,
  res: { data: unknown; meta: { rawKey: string | null } },
): T {
  const p = schema.safeParse(res.data);
  if (!p.success) throw new ResponseSchemaError(endpoint, res.meta.rawKey);
  return p.data;
}

export function r2RawStore(bucket: R2Bucket): RawStore {
  return {
    async put(key, body, meta) {
      await bucket.put(key, body, {
        httpMetadata: { contentType: "application/json" },
        customMetadata: { url: meta.url, fetched_at: String(meta.fetchedAt), status: String(meta.status) },
      });
    },
  };
}

export type CgDeps = {
  apiKey: string;
  gate: Gate;
  raw?: R2Bucket;
  fetchImpl?: typeof fetch;
  maxGateWaitMs?: number;
  /** Share of the daily soft cap this client may use (Gate.acquire). */
  dayCapFrac?: number;
  /** Daily credit cap of this client's category (Gate.acquire). */
  categoryDayCap?: number;
};

export function makeClient(d: CgDeps): CoinGeckoClient {
  return createCoinGeckoClient({
    apiKey: d.apiKey,
    gate: d.gate,
    ...(d.raw ? { rawStore: r2RawStore(d.raw) } : {}),
    ...(d.fetchImpl ? { fetchImpl: d.fetchImpl } : {}),
    ...(d.maxGateWaitMs !== undefined ? { maxGateWaitMs: d.maxGateWaitMs } : {}),
    ...(d.dayCapFrac !== undefined ? { dayCapFrac: d.dayCapFrac } : {}),
    ...(d.categoryDayCap !== undefined ? { categoryDayCap: d.categoryDayCap } : {}),
  });
}
