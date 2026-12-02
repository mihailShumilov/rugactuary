/**
 * M0 pilot cohort on the engine cron (protocol P1 §5 "Cold start"); ported from tools/probe/scripts/m0-pilot.ts
 * so it no longer depends on a laptop being awake. Not part of the committed track record.
 *
 * Every collect cron tick: a capture wave every 2 h until WAVE_END, then reserve observations for each head at
 * e = floor_hour(s + H), only inside [e, e + 2 h]. State lives in R2 RAW under pilot/m0/ (same JSON shapes as
 * docs/decisions/data/m0-pilot-*.json). Labelling stays offline: pull the files and run `m0-pilot.ts label <H>`.
 */
import { createCoinGeckoClient, type Gate } from "@rug-actuary/coingecko";
import { z } from "zod";

export const PILOT_PREFIX = "pilot/m0";
const DEXES = ["pumpswap", "meteora-damm-v2"] as const;
const BUCKETS = [
  { offset_h: 1, min: 0.75, max: 1.5 },
  { offset_h: 6, min: 5, max: 7.5 },
  { offset_h: 24, min: 22, max: 27 },
  { offset_h: 72, min: 68, max: 78 },
] as const;
const QUOTES: Record<string, "SOL" | "USDC"> = {
  So11111111111111111111111111111111111111112: "SOL",
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: "USDC",
};
const MIN_RESERVE = 25_000;
const MIN_TX_6H = 20;
const MAX_PAGES = 10;
const WAVE_EVERY_S = 2 * 3600;
export const WAVE_END = Date.UTC(2026, 11, 3, 14) / 1000;
/** Last 7-day observation window ends at most at floor_hour(WAVE_END + 7 d) + 2 h. */
export const PILOT_END = Date.UTC(2026, 11, 10, 17) / 1000;
const HEADS = [24, 72, 168] as const;

const Row = z.object({
  pool: z.string(),
  dex: z.string(),
  quote: z.enum(["SOL", "USDC"]),
  offset_h: z.number(),
  created_at: z.number(),
  s: z.number(),
  price_ref: z.number(),
  reserve_ref: z.number(),
  tx_6h: z.number(),
});
export type Row = z.infer<typeof Row>;
export const Cohort = z.object({
  waves: z.array(z.string()),
  filters: z.record(z.string(), z.unknown()),
  rows: z.array(Row),
});
export type Cohort = z.infer<typeof Cohort>;
const Obs = z.object({ present: z.boolean(), reserve_usd: z.number().nullable(), observed_at: z.number() });
export const ObsMap = z.record(z.string(), Obs);
export type ObsMap = z.infer<typeof ObsMap>;

const MegafilterItem = z.object({
  attributes: z.object({
    address: z.string(),
    pool_created_at: z.string(),
    reserve_in_usd: z.coerce.number().nullable(),
    base_token_price_usd: z.coerce.number().nullable(),
    transactions: z.object({ h6: z.object({ buys: z.number(), sells: z.number() }) }),
  }),
  relationships: z.object({ quote_token: z.object({ data: z.object({ id: z.string() }) }) }),
});
const ListResponse = z.object({ data: z.array(z.unknown()) });
const PoolsMultiItem = z.object({
  attributes: z.object({ address: z.string(), reserve_in_usd: z.coerce.number().nullable() }),
});

export const floorHour = (t: number) => Math.floor(t / 3600) * 3600;
export const rowId = (r: Row) => `${r.pool}:${r.offset_h}`;
export const emptyCohort = (): Cohort => ({
  waves: [],
  filters: { dexes: DEXES, buckets: BUCKETS, min_reserve: MIN_RESERVE, min_tx_6h: MIN_TX_6H, quotes: ["SOL", "USDC"] },
  rows: [],
});

/** Rows whose reserve observation for head h is due now and not yet taken. Pure. */
export function dueRows(rows: Row[], obs: ObsMap, h: number, now: number): Row[] {
  return rows.filter((r) => {
    const e = floorHour(r.s + h * 3600);
    return now >= e && now <= e + 2 * 3600 && !obs[rowId(r)];
  });
}

/** In-scope rows from one megafilter page (quote, reserve, activity, dedupe per (pool, bucket)). Pure. */
export function rowsFromPage(items: unknown[], dex: string, offset_h: number, s: number, seen: Set<string>): Row[] {
  const out: Row[] = [];
  for (const raw of items) {
    const parsed = MegafilterItem.safeParse(raw);
    if (!parsed.success) continue;
    const { attributes: a, relationships } = parsed.data;
    const quote = QUOTES[relationships.quote_token.data.id.replace(/^solana_/, "")];
    const tx6 = a.transactions.h6.buys + a.transactions.h6.sells;
    const reserve = a.reserve_in_usd ?? Number.NaN;
    const price = a.base_token_price_usd ?? Number.NaN;
    const createdAt = Math.floor(Date.parse(a.pool_created_at) / 1000);
    const id = `${a.address}:${offset_h}`;
    // A NaN would be stored as null and make every later Cohort.parse fail, wedging the pilot.
    if (!Number.isFinite(createdAt)) continue;
    if (!quote || !(reserve >= MIN_RESERVE) || !(tx6 >= MIN_TX_6H) || !(price > 0) || seen.has(id)) continue;
    seen.add(id);
    out.push({
      pool: a.address,
      dex,
      quote,
      offset_h,
      created_at: createdAt,
      s,
      price_ref: price,
      reserve_ref: reserve,
      tx_6h: tx6,
    });
  }
  return out;
}

type Deps = { bucket: R2Bucket; gate: Gate; apiKey: string; now?: () => number; fetchImpl?: typeof fetch };

async function getJson<T>(bucket: R2Bucket, key: string, schema: z.ZodType<T>, fallback: () => T): Promise<T> {
  const obj = await bucket.get(`${PILOT_PREFIX}/${key}`);
  return obj ? schema.parse(await obj.json()) : fallback();
}

async function putJson(bucket: R2Bucket, key: string, value: unknown): Promise<void> {
  await bucket.put(`${PILOT_PREFIX}/${key}`, `${JSON.stringify(value, null, 1)}\n`, {
    httpMetadata: { contentType: "application/json" },
  });
}

export async function pilotTick(deps: Deps): Promise<{ wave: number | null; observed: Record<number, number> }> {
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const result: { wave: number | null; observed: Record<number, number> } = { wave: null, observed: {} };
  if (now() > PILOT_END) return result;
  const cg = createCoinGeckoClient({
    apiKey: deps.apiKey,
    gate: deps.gate,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });
  const cohort = await getJson(deps.bucket, "cohort.json", Cohort, emptyCohort);

  const lastWave = cohort.waves.length ? Math.floor(Date.parse(cohort.waves.at(-1) ?? "") / 1000) : 0;
  if (now() < WAVE_END && now() - lastWave >= WAVE_EVERY_S) {
    const seen = new Set(cohort.rows.map(rowId));
    const before = cohort.rows.length;
    for (const dex of DEXES) {
      for (const b of BUCKETS) {
        for (let page = 1; page <= MAX_PAGES; page++) {
          const s = now();
          const { data } = await cg.request(
            "megafilterPools",
            {
              networks: "solana",
              dexes: dex,
              sort: "pool_created_at_desc",
              pool_created_hour_min: b.min,
              pool_created_hour_max: b.max,
              reserve_in_usd_min: MIN_RESERVE,
              tx_count_min: MIN_TX_6H,
              tx_count_duration: "6h",
              include: "quote_token",
              page,
            },
            { category: "probe" },
          );
          const items = ListResponse.parse(data).data;
          cohort.rows.push(...rowsFromPage(items, dex, b.offset_h, s, seen));
          if (items.length < 20) break;
        }
      }
    }
    cohort.waves.push(new Date(now() * 1000).toISOString());
    await putJson(deps.bucket, "cohort.json", cohort);
    result.wave = cohort.rows.length - before;
  }

  for (const h of HEADS) {
    const obs = await getJson(deps.bucket, `obs-${h}h.json`, ObsMap, (): ObsMap => ({}));
    const due = dueRows(cohort.rows, obs, h, now());
    if (due.length === 0) continue;
    for (let i = 0; i < due.length; i += 50) {
      const batch = due.slice(i, i + 50);
      const { data } = await cg.request(
        "poolsMulti",
        { addresses: [...new Set(batch.map((r) => r.pool))] },
        { category: "probe" },
      );
      const got = new Map<string, number | null>();
      for (const raw of ListResponse.parse(data).data) {
        const p = PoolsMultiItem.safeParse(raw);
        if (p.success) got.set(p.data.attributes.address, p.data.attributes.reserve_in_usd);
      }
      const t = now();
      for (const r of batch) {
        obs[rowId(r)] = { present: got.has(r.pool), reserve_usd: got.get(r.pool) ?? null, observed_at: t };
      }
    }
    await putJson(deps.bucket, `obs-${h}h.json`, obs);
    result.observed[h] = due.length;
  }
  return result;
}
