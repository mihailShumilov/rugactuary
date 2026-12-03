/**
 * Dataset export for `ml/` (BUILD_SPEC §6.6 D, ADR 007): every resolved forward prediction record (committed and
 * confirmed, with its outcome and committed feature vector) plus every labelled in-scope backfill row, as
 * `rug-actuary-rows/v1` JSONL with `source` and `provenance`. Written gzip to R2 RAW
 * `datasets/F1/L1/<YYYY-MM-DD>.jsonl.gz` with a manifest next to it. `rugml pull` reads the file; Python never
 * calls CoinGecko.
 */
import {
  backfillRowId,
  type DatasetRow,
  FEATURE_VERSION,
  featuresFromJson,
  LABEL_VERSION,
  lossFracOf,
  PredictionRecord,
  ROWS_FORMAT,
  rowsToJsonl,
  sha256Hex,
  windowEnd,
} from "@rug-actuary/core";
import { BACKFILL_TRADES_ROOT } from "../backfill/pool";

type ForwardJoin = {
  id: string;
  record_jcs: string;
  batch_id: string;
  s: number;
  pool_created_at: number;
  dex_id: string;
  quote_kind: string;
  o_status: "dead" | "alive" | "unresolvable";
  death_reason: DatasetRow["death_reason"];
  end_price_ratio: number | null;
  resolve_batch_id: string;
  features_json: string | null;
};

type BackfillJoin = {
  pool_address: string;
  offset_h: number;
  h: number;
  t0: number;
  e: number;
  status: "dead" | "alive" | "unresolvable";
  strict_l1: "dead" | "unresolvable:reserve" | "unresolvable:ohlcv";
  death_reason: DatasetRow["death_reason"];
  loss_frac: number | null;
  created_at: number;
  dex_id: string;
  quote_kind: string;
  run_id: string;
  raw_keys_json: string;
  ohlcv_raw_key: string | null;
  price_t0: number;
  trades_6h: number;
  vol_6h_usd: number;
  features_json: string;
  features_sha256: string;
  min_vol_6h_usd: number | null;
};

export type ExportResult = {
  key: string;
  manifestKey: string;
  forward: number;
  backfill: number;
  skipped: Record<string, number>;
  sha256: string;
};

export async function buildDatasetRows(
  db: D1Database,
): Promise<{ rows: DatasetRow[]; skipped: Record<string, number> }> {
  const skipped: Record<string, number> = {};
  const bump = (k: string) => {
    skipped[k] = (skipped[k] ?? 0) + 1;
  };
  const rows: DatasetRow[] = [];

  const fwd = (
    await db
      .prepare(
        `SELECT p.id, p.record_jcs, p.batch_id, b.block_time AS s, pl.created_at AS pool_created_at, pl.dex_id,
                pl.quote_kind, o.status AS o_status, o.death_reason, o.end_price_ratio, o.resolve_batch_id,
                f.json AS features_json
         FROM predictions p
         JOIN batches b ON b.batch_id = p.batch_id AND b.kind = 'commit' AND b.status = 'confirmed'
         JOIN outcomes o ON o.prediction_id = p.id
         JOIN pools pl ON pl.pool_address = p.pool_address
         LEFT JOIN features f ON f.pool_address = p.pool_address AND f.t0 = p.t0 AND f.feature_version = p.feature_version
         WHERE p.status = 'committed' AND p.feature_version = ? AND p.label_version = ? AND b.block_time IS NOT NULL
         ORDER BY p.id`,
      )
      .bind(FEATURE_VERSION, LABEL_VERSION)
      .all<ForwardJoin>()
  ).results;
  for (const r of fwd) {
    const rec = PredictionRecord.safeParse(JSON.parse(r.record_jcs));
    if (!rec.success) {
      bump("forward:bad_record");
      continue;
    }
    // Training uses the committed vector only (protocol §6): it must hash to the record's features_sha256.
    if (r.features_json === null || (await sha256Hex(r.features_json)) !== rec.data.features_sha256) {
      bump("forward:features_mismatch");
      continue;
    }
    const d = rec.data;
    rows.push({
      prediction_id: r.id,
      pool: d.pool,
      pool_created_at: r.pool_created_at,
      dex: d.dex as DatasetRow["dex"],
      quote: d.quote,
      offset_h: d.offset_h as DatasetRow["offset_h"],
      t0: d.t0,
      h: d.h,
      s: r.s,
      e: windowEnd(r.s, d.h),
      status: r.o_status,
      death_reason: r.death_reason,
      loss_frac: lossFracOf(r.end_price_ratio),
      model: d.model,
      p_death: d.p_death,
      p_a: d.p_a,
      p_b: d.p_b,
      features: featuresFromJson(r.features_json),
      source: "forward",
      provenance: { commit_batch: r.batch_id, resolve_batch: r.resolve_batch_id, features_sha256: d.features_sha256 },
    });
  }

  const bf = (
    await db
      .prepare(
        `SELECT l.pool_address, l.offset_h, l.h, l.t0, l.e, l.status, l.strict_l1, l.death_reason, l.loss_frac,
                bp.created_at, bp.dex_id, bp.quote_kind, bp.run_id, bp.raw_keys_json, l.ohlcv_raw_key,
                pt.price_t0, pt.trades_6h, pt.vol_6h_usd, pt.features_json, pt.features_sha256, r.min_vol_6h_usd
         FROM backfill_labels l
         JOIN backfill_points pt ON pt.pool_address = l.pool_address AND pt.offset_h = l.offset_h AND pt.in_scope = 1
         JOIN backfill_pools bp ON bp.pool_address = l.pool_address
         LEFT JOIN backfill_runs r ON r.run_id = bp.run_id
         WHERE pt.feature_version = ?
         ORDER BY l.pool_address, l.offset_h, l.h`,
      )
      .bind(FEATURE_VERSION)
      .all<BackfillJoin>()
  ).results;
  for (const r of bf) {
    const keys = [...(JSON.parse(r.raw_keys_json) as string[]), ...(r.ohlcv_raw_key ? [r.ohlcv_raw_key] : [])];
    rows.push({
      prediction_id: backfillRowId(r.pool_address, r.offset_h, r.h as 24 | 72 | 168),
      pool: r.pool_address,
      pool_created_at: r.created_at,
      dex: r.dex_id as DatasetRow["dex"],
      quote: r.quote_kind,
      offset_h: r.offset_h as DatasetRow["offset_h"],
      t0: r.t0,
      h: r.h as 24 | 72 | 168,
      s: r.t0, // no commit: the window starts at t0
      e: r.e,
      status: r.status,
      death_reason: r.death_reason,
      loss_frac: r.loss_frac,
      model: null,
      p_death: null,
      p_a: null,
      p_b: null,
      features: featuresFromJson(r.features_json),
      source: "backfill",
      provenance: {
        label_variant: "L1-PI",
        strict_l1: r.strict_l1,
        reserve_observed: false,
        scope_reserve: r.min_vol_6h_usd === null ? "none" : "proxy",
        min_vol_6h_usd: r.min_vol_6h_usd,
        vol_6h_usd: r.vol_6h_usd,
        trades_6h: r.trades_6h,
        price_t0: r.price_t0,
        features_sha256: r.features_sha256,
        run_id: r.run_id,
        raw_keys: [...new Set(keys)],
        trades_prefix: `${BACKFILL_TRADES_ROOT}${r.pool_address}/`,
      },
    });
  }
  return { rows, skipped };
}

async function gzip(text: string): Promise<ArrayBuffer> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}

export async function exportDataset(db: D1Database, raw: R2Bucket, now: number): Promise<ExportResult> {
  const { rows, skipped } = await buildDatasetRows(db);
  const jsonl = rowsToJsonl(rows);
  const sha256 = await sha256Hex(jsonl);
  const date = new Date(now * 1000).toISOString().slice(0, 10);
  const key = `datasets/${FEATURE_VERSION}/${LABEL_VERSION}/${date}.jsonl.gz`;
  const manifestKey = `datasets/${FEATURE_VERSION}/${LABEL_VERSION}/${date}.manifest.json`;
  const forward = rows.filter((r) => r.source === "forward").length;
  const backfill = rows.length - forward;
  await raw.put(key, await gzip(jsonl), {
    httpMetadata: { contentType: "application/gzip" },
    customMetadata: { sha256, format: ROWS_FORMAT },
  });
  const manifest = {
    format: ROWS_FORMAT,
    created_at: now,
    key,
    sha256_jsonl: sha256,
    rows: rows.length,
    forward,
    backfill,
    skipped,
    note: "backfill rows: L1-PI label, reserve unobserved (ADR 007); never part of the committed track record",
  };
  await raw.put(manifestKey, JSON.stringify(manifest, null, 1), { httpMetadata: { contentType: "application/json" } });
  return { key, manifestKey, forward, backfill, skipped, sha256 };
}
