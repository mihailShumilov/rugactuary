/**
 * Dataset export for `ml/` (BUILD_SPEC §6.6 D, ADR 007), as `rug-actuary-rows/v1` JSONL (gzip) with a manifest:
 *
 * - `datasets/F1/L1/<date>.jsonl.gz`: resolved forward prediction records only. A row needs a confirmed commit
 *   batch, a confirmed resolve batch, its frozen outcome record (record_jcs) consistent with e = floor(s + h), and
 *   the committed feature vector (sha256 = features_sha256).
 * - `datasets/F1/L1-PI/<date>.jsonl.gz`: labelled in-scope backfill rows, descriptive only (never training data).
 *   `status` is strict L1 (dead | unresolvable); the L1-PI outcome is `provenance.status_pi`.
 *
 * Rows are read, checked and written page by page: holding the whole dataset at once does not fit the 128 MB isolate.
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
  toHex,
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

/** Rows per D1 read (about 2 KB each). */
const PAGE_ROWS = 1_000;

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

type Bump = (reason: string) => void;

/** Forward rows in `prediction_id` order, one page at a time. */
async function* forwardPages(db: D1Database, bump: Bump, pageRows: number): AsyncGenerator<DatasetRow[]> {
  // Pages are separate reads. Only resolve batches confirmed at the start count, so a batch confirmed meanwhile is
  // left out whole instead of appearing in the later pages only.
  const confirmed = new Set(
    (
      await db
        .prepare("SELECT batch_id FROM batches WHERE kind = 'resolve' AND status = 'confirmed'")
        .all<{ batch_id: string }>()
    ).results.map((b) => b.batch_id),
  );
  // `+p.status` keeps SQLite off the status index: pages must walk the primary key, not sort the table each time.
  const stmt = db.prepare(
    `SELECT p.id, p.record_jcs, p.batch_id, b.block_time AS s, pl.created_at AS pool_created_at, pl.dex_id,
            pl.quote_kind, o.record_jcs AS outcome_jcs, o.resolve_batch_id, f.json AS features_json
     FROM predictions p
     CROSS JOIN batches b ON b.batch_id = p.batch_id AND b.kind = 'commit' AND b.status = 'confirmed'
     JOIN outcomes o ON o.prediction_id = p.id
     JOIN batches rb ON rb.batch_id = o.resolve_batch_id AND rb.kind = 'resolve' AND rb.status = 'confirmed'
     JOIN pools pl ON pl.pool_address = p.pool_address
     LEFT JOIN features f ON f.pool_address = p.pool_address AND f.t0 = p.t0 AND f.feature_version = p.feature_version
     WHERE p.id > ? AND +p.status = 'committed' AND p.feature_version = ? AND p.label_version = ?
       AND b.block_time IS NOT NULL
     ORDER BY p.id LIMIT ?`,
  );
  let after = "";
  for (;;) {
    const page = (await stmt.bind(after, FEATURE_VERSION, LABEL_VERSION, pageRows).all<ForwardJoin>()).results;
    const rows = await forwardRows(
      page.filter((r) => confirmed.has(r.resolve_batch_id)),
      bump,
    );
    if (rows.length > 0) yield rows;
    const last = page.at(-1);
    if (last === undefined || page.length < pageRows) return;
    after = last.id;
  }
}

async function forwardRows(fwd: readonly ForwardJoin[], bump: Bump): Promise<DatasetRow[]> {
  const rows: DatasetRow[] = [];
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

  return rows;
}

/** Backfill rows in (pool, offset, head) order, one page at a time. */
async function* backfillPages(db: D1Database, pageRows: number): AsyncGenerator<DatasetRow[]> {
  const stmt = db.prepare(
    `SELECT l.pool_address, l.offset_h, l.h, l.t0, l.e, l.status, l.strict_l1, l.death_reason, l.loss_frac,
            bp.created_at, bp.dex_id, bp.quote_kind, bp.run_id, bp.raw_keys_json, l.ohlcv_raw_key,
            pt.price_t0, pt.trades_6h, pt.vol_6h_usd, pt.features_json, pt.features_sha256, pt.proxy_json
     FROM backfill_labels l
     JOIN backfill_points pt ON pt.pool_address = l.pool_address AND pt.offset_h = l.offset_h AND pt.in_scope = 1
     JOIN backfill_pools bp ON bp.pool_address = l.pool_address
     WHERE (l.pool_address, l.offset_h, l.h) > (?, ?, ?) AND pt.feature_version = ? AND l.label_version = ?
     ORDER BY l.pool_address, l.offset_h, l.h LIMIT ?`,
  );
  let after: [string, number, number] = ["", 0, 0];
  for (;;) {
    const page = (await stmt.bind(...after, FEATURE_VERSION, BACKFILL_LABEL_VARIANT, pageRows).all<BackfillJoin>())
      .results;
    if (page.length > 0) yield backfillRows(page);
    const last = page.at(-1);
    if (last === undefined || page.length < pageRows) return;
    after = [last.pool_address, last.offset_h, last.h];
  }
}

function backfillRows(bf: readonly BackfillJoin[]): DatasetRow[] {
  const rows: DatasetRow[] = [];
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
  return rows;
}

/** gzip and SHA-256 of the pages' JSONL (the hash is of the uncompressed text). Only the gzip stays in memory. */
async function packJsonl(
  pages: AsyncIterable<DatasetRow[]>,
): Promise<{ gz: ArrayBuffer; sha256: string; rows: number }> {
  const enc = new TextEncoder();
  const digest = new crypto.DigestStream("SHA-256");
  const hash = digest.getWriter();
  const zip = new CompressionStream("gzip");
  const body = zip.writable.getWriter();
  let rows = 0;
  const write = async () => {
    try {
      for await (const page of pages) {
        const bytes = enc.encode(rowsToJsonl(page));
        await Promise.all([hash.write(bytes), body.write(bytes)]);
        rows += page.length;
      }
      await Promise.all([hash.close(), body.close()]);
    } catch (err) {
      // End both streams, or the reader below would wait forever. The first error is the one reported.
      await Promise.allSettled([hash.abort(err), body.abort(err), digest.digest]);
      throw err;
    }
  };
  const [, gz] = await Promise.all([write(), new Response(zip.readable).arrayBuffer()]);
  return { gz, sha256: toHex(new Uint8Array(await digest.digest)), rows };
}

async function writeFile(
  raw: R2Bucket,
  dir: string,
  date: string,
  pages: AsyncIterable<DatasetRow[]>,
  now: number,
  extra: Record<string, unknown>,
): Promise<ExportFile> {
  const { gz, sha256, rows } = await packJsonl(pages);
  const key = `${dir}/${date}.jsonl.gz`;
  const manifestKey = `${dir}/${date}.manifest.json`;
  await raw.put(key, gz, {
    httpMetadata: { contentType: "application/gzip" },
    customMetadata: { sha256, format: ROWS_FORMAT },
  });
  const manifest = { format: ROWS_FORMAT, created_at: now, key, sha256_jsonl: sha256, rows, ...extra };
  await raw.put(manifestKey, JSON.stringify(manifest, null, 1), { httpMetadata: { contentType: "application/json" } });
  return { key, manifestKey, rows, sha256 };
}

export async function exportDataset(
  db: D1Database,
  raw: R2Bucket,
  now: number,
  pageRows = PAGE_ROWS,
): Promise<ExportResult> {
  const skipped: Record<string, number> = {};
  const bump: Bump = (k) => {
    skipped[k] = (skipped[k] ?? 0) + 1;
  };
  const date = new Date(now * 1000).toISOString().slice(0, 10);
  const forward = await writeFile(
    raw,
    `datasets/${FEATURE_VERSION}/${LABEL_VERSION}`,
    date,
    forwardPages(db, bump, pageRows),
    now,
    // `skipped` is filled while the pages are read, before the manifest is written.
    { source: "forward", skipped, note: "resolved forward prediction records (protocol P1 §6 training input)" },
  );
  const backfill = await writeFile(
    raw,
    `datasets/${FEATURE_VERSION}/${BACKFILL_LABEL_VARIANT}`,
    date,
    backfillPages(db, pageRows),
    now,
    {
      source: "backfill",
      note: "descriptive only (ADR 007): status is strict L1, provenance.status_pi the L1-PI view; reserve unobserved; never training data",
    },
  );
  return { forward, backfill, skipped };
}
