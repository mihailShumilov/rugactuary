/**
 * The D1 source against the real migrations (node:sqlite stand-in for D1), seeded with the same synthetic pack the
 * fixtures mode serves. The route output must match the fixtures-mode output field for field.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { LatestResponse } from "@rug-actuary/core";
import { describe, expect, it } from "vitest";
import pack from "../../../fixtures/web/token-pack.json";
import { app } from "./app";

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "../../../packages/db/migrations/");

function sqliteD1(): { db: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:");
  for (const f of readdirSync(MIGRATIONS)
    .filter((n) => n.endsWith(".sql"))
    .sort())
    for (const stmt of readFileSync(join(MIGRATIONS, f), "utf8").split("--> statement-breakpoint"))
      if (stmt.trim()) raw.exec(stmt);
  const prepare = (sql: string) => {
    let params: SQLInputValue[] = [];
    const stmt = {
      bind(...args: unknown[]) {
        params = args as SQLInputValue[];
        return stmt;
      },
      all: async () => ({ results: raw.prepare(sql).all(...params), success: true, meta: {} }),
      first: async () => raw.prepare(sql).get(...params) ?? null,
    };
    return stmt;
  };
  return { db: { prepare } as unknown as D1Database, raw };
}

function seed(raw: DatabaseSync) {
  const ins = (table: string, row: Record<string, SQLInputValue>) => {
    const cols = Object.keys(row);
    raw
      .prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
      .run(...Object.values(row));
  };
  for (const p of pack.pools) ins("pools", { ...p, quote_mint: "q", first_seen_at: p.created_at, source: "forward" });
  for (const b of pack.batches)
    ins("batches", {
      ...b,
      kind: "commit",
      created_at: b.block_time ?? 0,
      n: 3,
      memo: "RA1|commit|x",
      status: "confirmed",
    });
  for (const c of pack.committed) {
    const { pool, ...r } = c;
    ins("predictions", {
      ...r,
      pool_address: pool,
      status: "committed",
      feature_version: "F1",
      label_version: "L1",
      el_frac: 0,
      lgd: 0,
      price_t0: 0.000421,
      reserve_t0: 1,
      leaf_hash: "00",
    });
  }
  let due = 0;
  for (const pt of pack.points)
    ins("decision_points", {
      pool_address: pt.pool,
      offset_h: pt.offset_h,
      due_at: due++,
      status: pt.status,
      reason: pt.reason,
    });
  for (const f of pack.features)
    ins("features", { pool_address: f.pool, t0: f.t0, feature_version: "F1", json: f.json });
  for (const s of pack.snapshots)
    ins("snapshots", { pool_address: s.pool, ts: s.ts, raw_keys: JSON.stringify(s.raw_keys) });

  // Resolved history: one commit batch, one pool, one committed 72 h head and its outcome per row.
  const batch = pack.batches[0];
  const driverByIndex = pack.driver_rows;
  pack.resolved.forEach((r, i) => {
    const t0 = r.s - 600;
    const id = `hist:${r.pool}:72`;
    ins("pools", {
      pool_address: r.pool,
      dex_id: r.dex,
      base_mint: `m${i}`,
      quote_mint: "q",
      quote_kind: r.quote,
      created_at: t0 - 86_400,
      first_seen_at: t0 - 86_400,
      source: "forward",
    });
    ins("batches", {
      batch_id: `hist-${i}`,
      kind: "commit",
      created_at: r.s,
      n: 1,
      memo: "RA1|commit|h",
      status: "confirmed",
      block_time: r.s,
    });
    ins("predictions", {
      id,
      batch_id: `hist-${i}`,
      pool_address: r.pool,
      t0,
      offset_h: r.offset_h,
      h: r.h,
      status: "committed",
      model_hash: batch?.batch_id ? "0".repeat(64) : "",
      feature_version: "F1",
      label_version: "L1",
      p_death: 0.4,
      el_frac: 0,
      lgd: 0,
      price_t0: 1,
      reserve_t0: r.reserve_t0,
      record_jcs: "{}",
      leaf_hash: "00",
    });
    ins("outcomes", {
      prediction_id: id,
      label_version: "L1",
      h: r.h,
      status: r.died ? "dead" : "alive",
      died: r.died ? 1 : 0,
      death_time: r.death_time,
      resolved_at: r.s + 100_000,
      resolve_batch_id: "r",
    });
    const d = driverByIndex[i];
    if (d) ins("features", { pool_address: r.pool, t0, feature_version: "F1", json: d.features_json });
  });
}

function bucket(): R2Bucket {
  return {
    async get(key: string) {
      const hash = key.replace("public/models/", "").replace(".json", "");
      const m = (pack.models as Record<string, unknown>)[hash];
      return m === undefined ? null : { text: async () => JSON.stringify(m) };
    },
  } as unknown as R2Bucket;
}

describe("token API over D1", () => {
  const { db, raw } = sqliteD1();
  seed(raw);
  const env = { MODE: "live", DB: db, PUBLIC: bucket() };
  const demo = pack.demo as Record<string, string>;
  const get = (path: string) => app.request(path, {}, env);
  // biome-ignore lint/suspicious/noExplicitAny: untyped JSON bodies in a test
  const json = async (path: string): Promise<any> => (await get(path)).json();

  it("serves the same report as fixtures mode", async () => {
    const live = await json(`/api/token/${demo.trained}`);
    // biome-ignore lint/suspicious/noExplicitAny: untyped JSON body in a test
    const fx: any = await (await app.request(`/api/token/${demo.trained}`, {}, { MODE: "fixtures" })).json();
    expect(live.status).toBe("ok");
    expect(live.mode).toBe("live");
    expect(live.heads).toEqual(fx.heads);
    // Same sizing; only the staleness clock differs (live: the wall clock, fixtures: the pack's frozen `now`).
    const { age_s: _a, stale: _s, ...liveSizing } = live.sizing;
    const { age_s: _fa, stale: _fs, ...fxSizing } = fx.sizing;
    expect(liveSizing).toEqual(fxSizing);
    expect(fx.sizing.stale).toBe(false);
    expect(live.cohort.curve.n).toBeGreaterThanOrEqual(30);
    expect(live.drivers.kind).toBe("features");
    expect(live.receipt.public_url).toContain("/public/batches/");
    expect(live.sources[0].raw_key).toContain("raw/pools_multi/");
  });

  it("honest states for the other tokens", async () => {
    expect((await json(`/api/token/${demo.out_of_scope}`)).text).toBe(
      "Outside model scope: pool reserve below $25,000",
    );
    expect((await json(`/api/token/${demo.late}`)).status).toBe("no_forecast");
    expect((await get("/api/token/11111111111111111111111111111111")).status).toBe(404);
    expect((await json(`/api/token/${demo.baserate}/size?budget=50`)).available).toBe(false);
  });

  it("lists the newest committed in-scope forecast per token, with live counts", async () => {
    const r = LatestResponse.parse(await json("/api/latest"));
    expect(r.mode).toBe("live");
    // Only in-scope pools with a committed 72 h head: the history pools have no `in_scope` flag.
    expect(r.rows.map((x) => x.mint).sort()).toEqual([demo.trained, demo.baserate].sort());
    expect(r.rows.every((x) => x.p_death !== null && x.batch_status === "confirmed")).toBe(true);
    expect(r.totals.commit_batches).toBe(pack.batches.length + pack.resolved.length);
    expect(r.totals.committed_forecasts).toBe(pack.batches.length * 3 + pack.resolved.length);
  });

  it("returns an empty board and zero counts before the first commit", async () => {
    const empty = sqliteD1();
    const res = await app.request("/api/latest", {}, { MODE: "live", DB: empty.db, PUBLIC: bucket() });
    expect(res.status).toBe(200);
    expect(LatestResponse.parse(await res.json())).toMatchObject({
      rows: [],
      totals: { committed_forecasts: 0, commit_batches: 0 },
    });
  });

  it("lists cohorts", async () => {
    const r = await json("/api/cohorts");
    expect(r.cohorts.some((c: { shown: boolean }) => c.shown)).toBe(true);
  });

  it("503s without storage bindings", async () => {
    const res = await app.request(`/api/token/${demo.trained}`, {}, { MODE: "live" });
    expect(res.status).toBe(503);
  });
});
