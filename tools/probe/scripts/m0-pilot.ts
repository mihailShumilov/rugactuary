/**
 * M0 pilot cohort (protocol P1 §5 "Cold start"). Not part of the committed track record.
 *
 *   pnpm probe:run tools/probe/scripts/m0-pilot.ts tick              # every ~10 min (background): capture waves
 *                                                                    # every 2 h until WAVE_END + reserve observations
 *   pnpm probe:run tools/probe/scripts/m0-pilot.ts label <24|72|168>  # after e: OHLCV labels (L1) + base rates
 *
 * Declared pilot deviations from P1: price_ref = megafilter base_token_price_usd at capture (CoinGecko's latest
 * price, not "last non-anomalous trade"); quote ∈ {wSOL, USDC} only (no tokenized-stock pools); a pool absent
 * from a successful poolsMulti response at e counts as delisted (no e + 24 h re-check); rows are unique per
 * (pool, offset bucket), keeping the first wave that saw the pool in that bucket; one OHLCV attempt at labelling
 * time (at or after e + 1 h); ages 0.75–1.5 h include rows younger than 1 h; no majors denylist.
 * Since 2 Dec 2026 ~20:00Z `tick` runs on the engine cron (apps/engine/src/pilot/m0-pilot.ts, state in R2
 * rugactuary-raw/pilot/m0/). Before `label`, pull cohort.json and obs-<H>h.json from R2 into docs/decisions/data/
 * as m0-pilot-cohort.json and m0-pilot-obs-<H>h.json.
 * Output: docs/decisions/data/m0-pilot-*.json (derived fields only, no raw API bodies).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createProbe } from "@rug-actuary/probe";

const OUT_DIR = join(new URL("../../..", import.meta.url).pathname, "docs", "decisions", "data");
const COHORT = join(OUT_DIR, "m0-pilot-cohort.json");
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
const INACTIVITY_H: Record<number, number> = { 24: 12, 72: 24, 168: 48 };
const DUST_USD = 100;
const WAVE_EVERY_S = 2 * 3600;
const WAVE_END = Date.parse("2026-12-03T14:00:00Z") / 1000;
const HEADS = [24, 72, 168] as const;

type Row = {
  pool: string;
  dex: string;
  quote: "SOL" | "USDC";
  offset_h: number;
  created_at: number;
  s: number; // capture time, unix seconds
  price_ref: number;
  reserve_ref: number;
  tx_6h: number;
};
type Cohort = { waves: string[]; filters: Record<string, unknown>; rows: Row[] };
type Obs = { present: boolean; reserve_usd: number | null; observed_at: number };
const rowId = (r: Row) => `${r.pool}:${r.offset_h}`;
type Json = Record<string, unknown>;

const probe = createProbe();
const [cmd, hArg] = process.argv.slice(2);
const floorHour = (t: number) => Math.floor(t / 3600) * 3600;
const num = (v: unknown) => (v === null || v === undefined ? Number.NaN : Number(v));
const save = (name: string, data: unknown) => {
  writeFileSync(join(OUT_DIR, name), `${JSON.stringify(data, null, 1)}\n`);
  console.log(`wrote docs/decisions/data/${name}`);
};

async function capture(): Promise<void> {
  const cohort: Cohort = existsSync(COHORT)
    ? loadCohort()
    : { waves: [], filters: { dexes: DEXES, buckets: BUCKETS, min_reserve: MIN_RESERVE, min_tx_6h: MIN_TX_6H, quotes: ["SOL", "USDC"] }, rows: [] };
  const rows = cohort.rows;
  const seen = new Set(rows.map(rowId));
  const before = rows.length;
  for (const dex of DEXES) {
    for (const b of BUCKETS) {
      for (let page = 1; page <= MAX_PAGES; page++) {
        const s = Math.floor(Date.now() / 1000);
        const { data } = await probe.call("megafilterPools", {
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
        });
        const items = ((data as Json).data as Json[] | undefined) ?? [];
        for (const it of items) {
          const a = it.attributes as Json;
          const rel = it.relationships as Json;
          const quoteId = String(((rel.quote_token as Json).data as Json).id ?? "");
          const quote = QUOTES[quoteId.replace(/^solana_/, "")];
          const tx = ((a.transactions as Json).h6 as Json) ?? {};
          const tx6 = num(tx.buys) + num(tx.sells);
          const reserve = num(a.reserve_in_usd);
          const pool = String(a.address);
          if (!quote || reserve < MIN_RESERVE || !(tx6 >= MIN_TX_6H) || seen.has(`${pool}:${b.offset_h}`)) continue;
          seen.add(`${pool}:${b.offset_h}`);
          rows.push({
            pool,
            dex,
            quote,
            offset_h: b.offset_h,
            created_at: Math.floor(Date.parse(String(a.pool_created_at)) / 1000),
            s,
            price_ref: num(a.base_token_price_usd),
            reserve_ref: reserve,
            tx_6h: tx6,
          });
        }
        if (items.length < 20) break;
      }
    }
  }
  cohort.waves.push(new Date().toISOString());
  save("m0-pilot-cohort.json", cohort);
  console.log(`wave ${cohort.waves.length}: +${rows.length - before} rows, total ${rows.length}`);
}

function loadCohort(): Cohort {
  return JSON.parse(readFileSync(COHORT, "utf8")) as Cohort;
}

const obsPath = (h: number) => join(OUT_DIR, `m0-pilot-obs-${h}h.json`);
function loadObs(h: number): Record<string, Obs> {
  return existsSync(obsPath(h)) ? (JSON.parse(readFileSync(obsPath(h), "utf8")) as Record<string, Obs>) : {};
}

/** Reserve observation at e for rows whose [e, e + 2 h] contains now (P1 §3); never outside that interval. */
async function observe(h: number): Promise<void> {
  const { rows } = loadCohort();
  const obs = loadObs(h);
  const now = Math.floor(Date.now() / 1000);
  const due = rows.filter((r) => {
    const e = floorHour(r.s + h * 3600);
    return now >= e && now <= e + 2 * 3600 && !obs[rowId(r)];
  });
  if (due.length === 0) return;
  for (let i = 0; i < due.length; i += 50) {
    const batch = due.slice(i, i + 50);
    const { data } = await probe.call("poolsMulti", { addresses: [...new Set(batch.map((r) => r.pool))] });
    const got = new Map(
      (((data as Json).data as Json[] | undefined) ?? []).map((p) => {
        const a = p.attributes as Json;
        return [String(a.address), num(a.reserve_in_usd)] as const;
      }),
    );
    for (const r of batch) {
      obs[rowId(r)] = { present: got.has(r.pool), reserve_usd: got.get(r.pool) ?? null, observed_at: now };
    }
  }
  writeFileSync(obsPath(h), `${JSON.stringify(obs, null, 1)}\n`);
  console.log(`observed H=${h}h: ${due.length} rows`);
}

async function tick(): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const waves = existsSync(COHORT) ? loadCohort().waves : [];
  const lastWave = waves.length ? Math.floor(Date.parse(waves.at(-1) ?? "") / 1000) : 0;
  if (now < WAVE_END && now - lastWave >= WAVE_EVERY_S) await capture();
  for (const h of HEADS) await observe(h);
  console.log(`${new Date().toISOString()} tick done, credits this run: ${probe.spent()}`);
}

async function label(h: number): Promise<void> {
  const { rows } = loadCohort();
  const end = loadObs(h);
  const I = INACTIVITY_H[h];
  if (!I) throw new Error(`H must be 24, 72 or 168`);

  const labels: Json[] = [];
  for (const r of rows) {
    const e = floorHour(r.s + h * 3600);
    if (Date.now() / 1000 < e + 3600) continue; // P1 §3: no OHLCV attempt before e + 1 h
    // One OHLCV attempt (declared pilot deviation). A failed or empty series is not decided yet: delisted wins first.
    let series: number[][] | null = null;
    try {
      const { data } = await probe.call("poolOhlcv", {
        address: r.pool,
        timeframe: "hour",
        aggregate: 1,
        currency: "usd",
        token: "base",
        include_empty_intervals: true,
        before_timestamp: e,
        limit: h + 2,
      });
      const attrs = ((data as Json).data as Json | undefined)?.attributes as Json | undefined;
      const candles = ((attrs?.ohlcv_list as number[][] | undefined) ?? []).map((c) => c.map(Number));
      // No lower bound: there are no candles after the last trade (ADR 001 §5), so the last returned close,
      // even from before s, is carried forward to e − 1 h with volume 0.
      const used = candles.filter((c) => (c[0] ?? 0) + 3600 <= e).sort((x, y) => (x[0] ?? 0) - (y[0] ?? 0));
      if (used.length > 0) {
        const byTs = new Map(used.map((c) => [c[0] ?? 0, c]));
        let last = used[0] as number[];
        series = [];
        for (let t = used[0]?.[0] ?? 0; t <= e - 3600; t += 3600) {
          const c = byTs.get(t);
          if (c) last = c;
          series.push(c ?? [t, last[4] ?? 0, last[4] ?? 0, last[4] ?? 0, last[4] ?? 0, 0]);
        }
      }
    } catch (err) {
      console.error(`ohlcv ${r.pool}: ${(err as Error).message}`);
    }
    const priceEnd = series?.at(-1)?.[4] ?? Number.NaN;
    const tailVol = series ? series.filter((c) => (c[0] ?? 0) >= e - I * 3600).reduce((s, c) => s + (c[5] ?? 0), 0) : Number.NaN;
    const o = end[rowId(r)];
    const reserveOk = o?.present === true && o.reserve_usd !== null && Number.isFinite(o.reserve_usd);
    let status: string;
    let reason: string | null = null;
    // P1 §3 decision order: price/inactivity → delisted → ohlcv unavailable → reserve unavailable → reserve.
    if (series && priceEnd <= 0.1 * r.price_ref) [status, reason] = ["dead", "price"];
    else if (series && tailVol < DUST_USD) [status, reason] = ["dead", "inactive"];
    else if (o && !o.present) [status, reason] = ["dead", "delisted"];
    else if (!series) [status, reason] = ["unresolvable", "ohlcv"];
    else if (!reserveOk) [status, reason] = ["unresolvable", "reserve"];
    else if ((o?.reserve_usd ?? 0) <= Math.max(2000, 0.15 * r.reserve_ref)) [status, reason] = ["dead", "reserve"];
    else status = "alive";
    labels.push({ pool: r.pool, dex: r.dex, offset_h: r.offset_h, status, reason, end_price_ratio: priceEnd / r.price_ref, tail_volume_usd: tailVol });
  }

  const rates: Record<string, { n: number; dead: number; rate: number }> = {};
  for (const l of labels) {
    if (l.status === "unresolvable") continue;
    for (const key of [`${l.dex}|${l.offset_h}`, `${l.dex}|*`, "*|*"]) {
      const c = rates[key] ?? { n: 0, dead: 0, rate: 0 };
      c.n++;
      if (l.status === "dead") c.dead++;
      c.rate = c.dead / c.n;
      rates[key] = c;
    }
  }
  save(`m0-pilot-labels-${h}h.json`, { labelled_at: new Date().toISOString(), h, inactivity_h: I, dust_usd: DUST_USD, rates, labels });
  console.log(JSON.stringify(rates, null, 1));
  console.log(`credits this run: ${probe.spent()}`);
}

const h = Number(hArg);
if (cmd === "tick") await tick();
else if (cmd === "label") await label(h);
else console.log("usage: m0-pilot.ts tick | label <24|72|168>");
