/**
 * Writes the synthetic token pack for `pnpm demo` (MODE=fixtures): fixtures/web/token-pack.json.
 * Everything is invented and deterministic: no network, no keys, no real tokens. Run: pnpm fixtures:token
 *
 * Tokens: TRAINED (in scope, trained-model-like prediction with lgd_p90, sizing shows), BASERATE (in scope, M0-like
 * rates model, sizing unavailable), OUT_OF_SCOPE (reserve below $25k), LATE (in scope, forecast never committed),
 * and any other address is unknown.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  buildBatch,
  buildPredictionRecords,
  canonicalize,
  computeModelHash,
  F1_FEATURES,
  HEADS_H,
  type HeadH,
  type HeadInput,
  loadModel,
  type Model,
  type PredictionRecord,
  predictHead,
} from "../../packages/core/src/index";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** Deterministic base58 address from a label. */
function addr(label: string): string {
  let n = BigInt(`0x${createHash("sha256").update(`rug-actuary-fixture:${label}`).digest("hex")}`);
  let out = "";
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  return out.padStart(44, "1").slice(-44).replace(/^1+/, "A");
}

// Small deterministic PRNG.
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const NOW = Math.floor(Date.UTC(2026, 11, 3, 8, 0, 0) / 1000);
const HOUR = 3600;

const TRAINED = addr("token:trained");
const BASERATE = addr("token:baserate");
const OUT_OF_SCOPE = addr("token:out-of-scope");
const LATE = addr("token:late");
const POOLS = {
  trained: addr("pool:trained"),
  baserate: addr("pool:baserate"),
  oos: addr("pool:out-of-scope"),
  late: addr("pool:late"),
};

type Feat = Record<string, number | null>;
const baseFeatures = (o: Partial<Feat>): Feat => {
  const f: Feat = Object.fromEntries(F1_FEATURES.map((n) => [n, 0]));
  Object.assign(f, {
    age_h: 24.2,
    offset_bucket_24: 1,
    dex_pumpswap: 1,
    quote_sol: 1,
    gt_category_pumpfun: 1,
    launchpad_details_present: 1,
    hour_utc_sin: 0.5,
    hour_utc_cos: 0.866025,
    reserve_t0_log: 5.255,
    reserve_growth: 0.62,
    lp_removed_usd_frac: 0.12,
    lp_events_n: 3,
    vol_first_1h_log: 5.1,
    vol_last_1h_log: 3.9,
    vol_last_6h_log: 4.8,
    trades_last_1h: 41,
    trades_last_6h: 260,
    buy_sell_ratio_6h: 0.7,
    net_flow_6h_frac: -0.04,
    anomalous_frac: 0.02,
    uniq_traders_first_1h: 140,
    uniq_traders_6h: 90,
    top5_buyer_share: 0.46,
    new_buyer_rate_6h: 7.5,
    dev_sold_frac: 0.64,
    dev_sell_usd_log: 4.4,
    dev_sells_n: 6,
    dev_first_sell_h: 3.5,
    ret_since_open: -0.55,
    max_drawdown: 0.7,
    vol_realized_1h: 0.09,
    minutes_since_last_trade: 1.2,
  });
  return Object.assign(f, o);
};

// ---------- models ----------

const rates = (p: number, n: number, extra: Record<string, { p: number; n: number }> = {}) => ({
  "24": { p, n },
  "72": { p, n },
  "168": { p, n },
  ...extra,
});

const coef = (m: Record<string, number>) => F1_FEATURES.map((n) => m[n] ?? 0);
const logisticHead = (intercept: number) => ({
  kind: "logistic",
  logistic: {
    median: F1_FEATURES.map(() => 0),
    mean: F1_FEATURES.map(() => 0),
    scale: F1_FEATURES.map(() => 1),
    coef: coef({ dev_sold_frac: 2.5, lp_removed_usd_frac: 3, max_drawdown: 1.5, trades_last_6h: -0.004 }),
    missing: [],
    missing_coef: [],
    intercept,
  },
  calibration: { kind: "isotonic", x: [0, 1], y: [0, 1] },
});

async function sealed(model: Record<string, unknown>): Promise<Model> {
  const hash = await computeModelHash(model);
  return loadModel({ ...model, model_hash: hash }, hash);
}

const trained = await sealed({
  format: "rug-actuary-model/v1",
  model_id: "SYNTH-T",
  kind: "logistic",
  feature_version: "F1",
  label_version: "L1",
  features: [...F1_FEATURES],
  heads: { "24": logisticHead(-2.6), "72": logisticHead(-2.2), "168": logisticHead(-1.8) },
  baseline_a: { rates: rates(0.31, 400) },
  splits: { T_a: 1, T_cut: 2, T_end: 3 },
  lgd: { by_cohort: { "pumpswap|SOL": 0.92 }, default: 0.9 },
  lgd_p90: { by_cohort: { "pumpswap|SOL": 1 }, default: 1 },
  survivor_loss: { by_cohort: { "pumpswap|SOL": 0.08 }, default: 0.1 },
  loss_head: 72,
  card: { note: "Synthetic demo model. Not trained on real data." },
});

const baseRate = await sealed({
  format: "rug-actuary-model/v1",
  model_id: "SYNTH-M0",
  kind: "rates",
  feature_version: "F1",
  label_version: "L1",
  features: [...F1_FEATURES],
  rates: rates(0.31, 812, {
    "24|meteora-damm-v2": { p: 0.36, n: 120 },
    "24|meteora-damm-v2|24": { p: 0.4, n: 45 },
    "72|meteora-damm-v2": { p: 0.36, n: 120 },
    "72|meteora-damm-v2|24": { p: 0.4, n: 45 },
    "168|meteora-damm-v2": { p: 0.36, n: 120 },
    "168|meteora-damm-v2|24": { p: 0.4, n: 45 },
  }),
  lgd: { by_cohort: {}, default: 0.88 },
  survivor_loss: { by_cohort: {}, default: 0.09 },
  card: {
    note: "Synthetic demo model. Not trained on real data.",
    placeholder_heads: {
      "72": "copy of the 24 h baseline A table (not an estimate of the 72 h rate)",
      "168": "copy of the 24 h baseline A table (not an estimate of the 7-day rate)",
    },
  },
});

// ---------- committed forecasts ----------

const T0 = NOW - 3000;
const featuresTrained = baseFeatures({});
const featuresBaserate = baseFeatures({
  dex_pumpswap: 0,
  dex_damm_v2: 1,
  quote_sol: 0,
  quote_usdc: 1,
  reserve_t0_log: 4.78,
  dev_sold_frac: 0.05,
  lp_removed_usd_frac: 0,
  max_drawdown: 0.2,
});

const values = (f: Feat) => F1_FEATURES.map((n) => f[n] ?? Number.NaN);

async function records(opts: {
  model: Model;
  pool: string;
  mint: string;
  dex: "pumpswap" | "meteora-damm-v2";
  quote: "SOL" | "USDC";
  reserve: number;
  price: number;
  feats: Feat;
}): Promise<PredictionRecord[]> {
  const batch = `c-2026-12-03T07:45Z-${opts.model.model_hash.slice(0, 8)}`;
  const heads = {} as Record<HeadH, HeadInput>;
  for (const h of HEADS_H) {
    const r = predictHead(opts.model, {
      h,
      dex: opts.dex,
      quote: opts.quote,
      offsetH: 24,
      features: values(opts.feats),
    });
    heads[h] = { pDeath: r.p, pA: r.pA, pB: r.pB, lgd: r.lgd, elFrac: r.elFrac };
  }
  const featuresSha256 = createHash("sha256").update(canonicalize(opts.feats)).digest("hex");
  return buildPredictionRecords(
    {
      batch,
      pool: opts.pool,
      mint: opts.mint,
      dex: opts.dex,
      quote: opts.quote,
      t0: T0,
      offsetH: 24,
      model: opts.model.model_hash,
      fv: "F1",
      lv: "L1",
      featuresSha256,
      gtScoreT0: 71.5,
      priceT0: 0.000421,
      reserveT0: opts.reserve,
    },
    heads,
  );
}

const recTrained = await records({
  model: trained,
  pool: POOLS.trained,
  mint: TRAINED,
  dex: "pumpswap",
  quote: "SOL",
  reserve: 180_000,
  price: 0.000421,
  feats: featuresTrained,
});
const recBaserate = await records({
  model: baseRate,
  pool: POOLS.baserate,
  mint: BASERATE,
  dex: "meteora-damm-v2",
  quote: "USDC",
  reserve: 60_000,
  price: 0.000421,
  feats: featuresBaserate,
});

const batchA = await buildBatch(recTrained);
const batchB = await buildBatch(recBaserate);
const batchRows = [
  { batch_id: recTrained[0]?.batch as string, merkle_root: batchA.root },
  { batch_id: recBaserate[0]?.batch as string, merkle_root: batchB.root },
].map((b) => ({ ...b, tx_sig: null, block_time: T0 + 600, public_url: null }));

const committed = [...recTrained, ...recBaserate].map((r) => ({
  id: `${r.batch}:${r.pool}:${r.h}`,
  batch_id: r.batch,
  pool: r.pool,
  h: r.h,
  t0: r.t0,
  offset_h: r.offset_h,
  model_hash: r.model,
  p_death: r.p_death,
  record_jcs: canonicalize(r),
}));

// ---------- resolved history of the demo cohorts ----------

type Resolved = {
  pool: string;
  offset_h: 24;
  h: number;
  dex: string;
  quote: string;
  reserve_t0: number;
  s: number;
  died: boolean;
  death_time: number | null;
};
type DriverRow = {
  dex: string;
  quote: string;
  offset_h: number;
  reserve_t0: number;
  died: boolean;
  features_json: string;
};

function history(
  label: string,
  n: number,
  dex: string,
  quote: string,
  reserve: number,
  deathRate: number,
  seed: number,
) {
  const rand = rng(seed);
  const resolved: Resolved[] = [];
  const driverRows: DriverRow[] = [];
  for (let i = 0; i < n; i++) {
    const died = rand() < deathRate;
    const s = NOW - (8 + Math.floor(rand() * 10)) * 24 * HOUR;
    const pool = addr(`hist:${label}:${i}`);
    // Half the rows are followed for the 72 h window, half for 7 days. L1 dates a death at the end of the window, so
    // the cohort curve steps at 72 h and 168 h and its follow-up is exactly 7 days (no claim beyond that).
    const h = rand() < 0.5 ? 72 : 168;
    const e = Math.floor((s + h * HOUR) / HOUR) * HOUR;
    const deathAt = died ? e : null;
    resolved.push({
      pool,
      offset_h: 24,
      h,
      dex,
      quote,
      reserve_t0: reserve,
      s,
      died,
      death_time: deathAt,
    });
    const f = baseFeatures({
      dev_sold_frac: died ? 0.4 + rand() * 0.5 : rand() * 0.12,
      lp_removed_usd_frac: died ? 0.08 + rand() * 0.3 : rand() * 0.03,
      max_drawdown: died ? 0.65 + rand() * 0.3 : 0.1 + rand() * 0.4,
      trades_last_6h: died ? 20 + rand() * 100 : 150 + rand() * 450,
      ret_since_open: died ? -0.9 + rand() * 0.4 : -0.3 + rand() * 2,
    });
    driverRows.push({ dex, quote, offset_h: 24, reserve_t0: reserve, died, features_json: canonicalize(f) });
  }
  return { resolved, driverRows };
}

const hA = history("trained", 90, "pumpswap", "SOL", 150_000, 0.4, 7);
const hB = history("baserate", 14, "meteora-damm-v2", "USDC", 50_000, 0.35, 11);

// ---------- pack ----------

const pool = (
  pool_address: string,
  dex_id: string,
  base_mint: string,
  quote_kind: string,
  created_at: number,
  in_scope: number | null,
  scope_reason: string | null,
) => ({ pool_address, dex_id, base_mint, quote_kind, created_at, in_scope, scope_reason });

const pack = {
  v: 1,
  note: "Synthetic demo pack. Every token, pool, price, model and outcome here is invented.",
  now: NOW,
  demo: { trained: TRAINED, baserate: BASERATE, out_of_scope: OUT_OF_SCOPE, late: LATE },
  pools: [
    pool(POOLS.trained, "pumpswap", TRAINED, "SOL", T0 - 87_000, 1, null),
    pool(POOLS.baserate, "meteora-damm-v2", BASERATE, "USDC", T0 - 87_000, 1, null),
    pool(POOLS.oos, "pumpswap", OUT_OF_SCOPE, "SOL", T0 - 87_000, 0, "reserve"),
    pool(POOLS.late, "pumpswap", LATE, "SOL", T0 - 87_000, 1, null),
  ],
  committed,
  points: [
    { pool: POOLS.trained, status: "done", reason: null, offset_h: 24 },
    { pool: POOLS.baserate, status: "done", reason: null, offset_h: 24 },
    { pool: POOLS.oos, status: "skipped", reason: "scope:reserve", offset_h: 24 },
    { pool: POOLS.late, status: "skipped", reason: "commit_late", offset_h: 24 },
  ],
  features: [
    { pool: POOLS.trained, t0: T0, json: canonicalize(featuresTrained) },
    { pool: POOLS.baserate, t0: T0, json: canonicalize(featuresBaserate) },
  ],
  snapshots: [
    { pool: POOLS.trained, ts: T0, raw_keys: [`raw/pools_multi/${POOLS.trained}/${T0}.json`] },
    { pool: POOLS.baserate, ts: T0, raw_keys: [`raw/pools_multi/${POOLS.baserate}/${T0}.json`] },
  ],
  batches: batchRows,
  models: { [trained.model_hash]: trained, [baseRate.model_hash]: baseRate },
  resolved: [...hA.resolved, ...hB.resolved],
  driver_rows: hA.driverRows,
};

const dir = new URL("../web/", import.meta.url);
mkdirSync(dir, { recursive: true });
const out = new URL("token-pack.json", dir);
writeFileSync(out, `${JSON.stringify(pack)}\n`);
console.log(`wrote ${out.pathname}: ${pack.pools.length} pools, ${pack.resolved.length} resolved rows`);
