/**
 * Dataset export for `ml/` (BUILD_SPEC §6.6 D, ADR 007), as `rug-actuary-rows/v1` JSONL (gzip) with a manifest:
 *
 * - `datasets/F1/L1/<date>.jsonl.gz`: resolved forward prediction records only. A row needs a confirmed commit
 *   batch, a confirmed resolve batch, its frozen outcome record (record_jcs) consistent with e = floor(s + h), and
 *   the committed feature vector (sha256 = features_sha256).
 * - `datasets/F1/L1-PI/<date>.jsonl.gz`: labelled in-scope backfill rows, descriptive only (never training data).
 *   `status` is strict L1 (dead | unresolvable); the L1-PI outcome is `provenance.status_pi`.
 *
 * `rugml pull` reads the files; Python never calls CoinGecko.
 */
import {
  BACKFILL_LABEL_VARIANT,
  backfillRowId,
  type DatasetRow,
  FEATURE_VERSION,
  featuresFromJson,
  HOUR_S,
  LABEL_VERSION,
  lossFracOf,
  OutcomeRecord,
  PredictionRecord,
  ROWS_FORMAT,
  rowsToJsonl,
  sha256Hex,
  strictL1Status,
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
  outcome_jcs: string | null;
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
  proxy_json: string | null;
};

export type ExportFile = { key: string; manifestKey: string; rows: number; sha256: string };
export type ExportResult = {
  forward: ExportFile;
  backfill: ExportFile;
  skipped: Record<string, number>;
};

/** The outcome record must belong to a window ending at e = floor(s + h): death in [s, e], reserve read at e. */
function outcomeMatchesWindow(o: OutcomeRecord, s: number, e: number): boolean {
  if (o.death_time !== null && !(o.death_time >= s && o.death_time <= e)) return false;
  const at = o.reserve_observed_at;
  if (at === null) return true;
  return (at >= e && at <= e + 2 * HOUR_S) || (at >= e + 24 * HOUR_S && at <= e + 26 * HOUR_S);
}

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
                pl.quote_kind, o.record_jcs AS outcome_jcs, o.resolve_batch_id, f.json AS features_json
         FROM predictions p
         JOIN batches b ON b.batch_id = p.batch_id AND b.kind = 'commit' AND b.status = 'confirmed'
         JOIN outcomes o ON o.prediction_id = p.id
         JOIN batches rb ON rb.batch_id = o.resolve_batch_id AND rb.kind = 'resolve' AND rb.status = 'confirmed'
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
    const out = r.outcome_jcs === null ? null : OutcomeRecord.safeParse(JSON.parse(r.outcome_jcs));
    if (!out?.success || out.data.prediction_id !== r.id || out.data.h !== d.h) {
      bump("forward:bad_outcome_record");
      continue;
    }
    const e = windowEnd(r.s, d.h);
    if (!outcomeMatchesWindow(out.data, r.s, e)) {
      bump("forward:outcome_window_mismatch");
      continue;
    }
    const o = out.data;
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
      e,
      status: o.status,
      death_reason: o.death_reason,
      loss_frac: lossFracOf(o.end_price_ratio),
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
                pt.price_t0, pt.trades_6h, pt.vol_6h_usd, pt.features_json, pt.features_sha256, pt.proxy_json
         FROM backfill_labels l
         JOIN backfill_points pt ON pt.pool_address = l.pool_address AND pt.offset_h = l.offset_h AND pt.in_scope = 1
         JOIN backfill_pools bp ON bp.pool_address = l.pool_address
         WHERE pt.feature_version = ? AND l.label_version = ?
         ORDER BY l.pool_address, l.offset_h, l.h`,
      )
      .bind(FEATURE_VERSION, BACKFILL_LABEL_VARIANT)
      .all<BackfillJoin>()
  ).results;
  for (const r of bf) {
    const keys = [...(JSON.parse(r.raw_keys_json) as string[]), ...(r.ohlcv_raw_key ? [r.ohlcv_raw_key] : [])];
    const proxy = (r.proxy_json ? JSON.parse(r.proxy_json) : { mode: "none" }) as Record<string, unknown>;
    const minVol = typeof proxy.min_vol_6h_usd === "number" ? proxy.min_vol_6h_usd : null;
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
      status: strictL1Status(r.strict_l1), // never "alive": the reserve at e was not observed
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
        status_pi: r.status,
        strict_l1: r.strict_l1,
        reserve_observed: false,
        scope_reserve: minVol === null ? "none" : "proxy",
        min_vol_6h_usd: minVol,
        proxy,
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

async function writeFile(
  raw: R2Bucket,
  dir: string,
  date: string,
  rows: readonly DatasetRow[],
  now: number,
  extra: Record<string, unknown>,
): Promise<ExportFile> {
  const jsonl = rowsToJsonl(rows);
  const sha256 = await sha256Hex(jsonl);
  const key = `${dir}/${date}.jsonl.gz`;
  const manifestKey = `${dir}/${date}.manifest.json`;
  await raw.put(key, await gzip(jsonl), {
    httpMetadata: { contentType: "application/gzip" },
    customMetadata: { sha256, format: ROWS_FORMAT },
  });
  const manifest = { format: ROWS_FORMAT, created_at: now, key, sha256_jsonl: sha256, rows: rows.length, ...extra };
  await raw.put(manifestKey, JSON.stringify(manifest, null, 1), { httpMetadata: { contentType: "application/json" } });
  return { key, manifestKey, rows: rows.length, sha256 };
}

export async function exportDataset(db: D1Database, raw: R2Bucket, now: number): Promise<ExportResult> {
  const { rows, skipped } = await buildDatasetRows(db);
  const date = new Date(now * 1000).toISOString().slice(0, 10);
  const forward = await writeFile(
    raw,
    `datasets/${FEATURE_VERSION}/${LABEL_VERSION}`,
    date,
    rows.filter((r) => r.source === "forward"),
    now,
    { source: "forward", skipped, note: "resolved forward prediction records (protocol P1 §6 training input)" },
  );
  const backfill = await writeFile(
    raw,
    `datasets/${FEATURE_VERSION}/${BACKFILL_LABEL_VARIANT}`,
    date,
    rows.filter((r) => r.source === "backfill"),
    now,
    {
      source: "backfill",
      note: "descriptive only (ADR 007): status is strict L1, provenance.status_pi the L1-PI view; reserve unobserved; never training data",
    },
  );
  return { forward, backfill, skipped };
}
