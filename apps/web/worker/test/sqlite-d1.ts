/**
 * Test-only stand-ins: a minimal D1Database over node:sqlite with the real migrations applied, an in-memory
 * R2 bucket, and a seeder that writes a fixture pack into them (what the engine would have written).
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { canonicalBytes, canonicalize, leafHash, toHex } from "@rug-actuary/core";
import type { FixtureTables } from "../data/fixture-source";

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "../../../../packages/db/migrations/");

export function sqliteD1(): { db: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:");
  for (const f of readdirSync(MIGRATIONS)
    .filter((n) => n.endsWith(".sql"))
    .sort()) {
    for (const stmt of readFileSync(join(MIGRATIONS, f), "utf8").split("--> statement-breakpoint")) {
      if (stmt.trim()) raw.exec(stmt);
    }
  }
  const prepare = (sql: string) => {
    let params: SQLInputValue[] = [];
    const stmt = {
      bind(...args: unknown[]) {
        params = args as SQLInputValue[];
        return stmt;
      },
      async all() {
        return { results: raw.prepare(sql).all(...params), success: true, meta: {} };
      },
      async first() {
        return raw.prepare(sql).get(...params) ?? null;
      },
      async run() {
        raw.prepare(sql).run(...params);
        return { success: true, meta: {} };
      },
    };
    return stmt;
  };
  return { db: { prepare } as unknown as D1Database, raw };
}

export function memoryR2(files: Record<string, string>): R2Bucket {
  return {
    async get(key: string) {
      const body = files[key];
      if (body === undefined) return null;
      return {
        body: new Response(body).body,
        httpEtag: `"${key.length}-${body.length}"`,
        text: async () => body,
      };
    },
  } as unknown as R2Bucket;
}

/** Write the fixture world into D1 tables the way the engine would. */
export async function seed(raw: DatabaseSync, t: FixtureTables): Promise<void> {
  const ins = (table: string, row: Record<string, SQLInputValue>) => {
    const cols = Object.keys(row);
    raw
      .prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
      .run(...Object.values(row));
  };
  for (const b of t.batches) ins("batches", { ...b });
  // A failed batch must never show up in public reads.
  ins("batches", {
    batch_id: "c-failed",
    kind: "commit",
    created_at: t.pack.now,
    n: 0,
    memo: "RA1|commit|c-failed",
    status: "failed",
  });
  for (const p of t.predictions) {
    const r = p.record;
    ins("predictions", {
      id: `${r.batch}:${r.pool}:${r.h}`,
      batch_id: r.batch,
      pool_address: r.pool,
      t0: r.t0,
      offset_h: r.offset_h,
      h: r.h,
      status: p.status,
      skip_reason: p.skip_reason,
      model_hash: r.model,
      feature_version: r.fv,
      label_version: r.lv,
      p_death: r.p_death,
      el_frac: r.el_frac,
      lgd: r.lgd,
      price_t0: r.price_t0,
      reserve_t0: r.reserve_t0,
      gt_score_t0: r.gt_score_t0,
      record_jcs: canonicalize(r),
      leaf_hash: toHex(await leafHash(canonicalBytes(r))),
    });
  }
  for (const o of t.outcomes) {
    const r = o.record;
    ins("outcomes", {
      prediction_id: r.prediction_id,
      label_version: "L1",
      h: r.h,
      status: r.status,
      reason: r.reason,
      died: r.died === null ? null : r.died ? 1 : 0,
      death_time: r.death_time,
      death_reason: r.death_reason,
      end_price: r.end_price,
      end_price_ratio: r.end_price_ratio,
      end_reserve_usd: r.end_reserve_usd,
      tail_volume_usd: r.tail_volume_usd,
      reserve_observed_at: r.reserve_observed_at,
      resolved_at: t.pack.now,
      resolve_batch_id: o.resolve_batch_id,
    });
  }
  let i = 0;
  for (const s of t.pack.decision_point_skips) {
    for (let k = 0; k < s.n; k++) {
      ins("decision_points", {
        pool_address: `dp-${i++}`,
        offset_h: 1,
        due_at: t.pack.now,
        status: "skipped",
        reason: s.reason,
      });
    }
  }
  for (const s of t.pack.decision_point_status.filter((x) => x.status !== "skipped")) {
    for (let k = 0; k < s.n; k++) {
      ins("decision_points", { pool_address: `dp-${i++}`, offset_h: 1, due_at: t.pack.now, status: s.status });
    }
  }
  for (const s of t.pack.metrics_snapshots) ins("metrics_snapshots", { ...s });
}

export function publicFiles(t: FixtureTables): Record<string, string> {
  const files: Record<string, string> = { ...t.pack.files };
  for (const [hash, m] of Object.entries(t.pack.models)) files[`public/models/${hash}.json`] = JSON.stringify(m);
  return files;
}
