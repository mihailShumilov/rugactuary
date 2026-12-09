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
import { d1TokenSource } from "./data/token-source";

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

  it("health: in replay names the freeze time (latest confirmed commit); live has none", async () => {
    const replay = await (await app.request("/api/health", {}, { ...env, MODE: "replay" })).json();
    const latest = Math.max(...pack.batches.map((b) => b.block_time ?? 0));
    expect(replay).toEqual({ ok: true, mode: "replay", frozen_at: latest });
    expect(await json("/api/health")).toEqual({ ok: true, mode: "live" });
  });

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

  describe("GET /api/wallet/:address (live, engine faked)", () => {
    const WALLET = "Ed8CkzhNCwmP8SsU9DdvPyD5fKRsjGVGgvBoCtqkin1X";
    const allow = { limit: async () => ({ success: true }) };
    const engine = (answer: unknown) => {
      const calls: string[] = [];
      return {
        calls,
        rpc: {
          walletHoldings: async (a: string) => {
            calls.push(a);
            return answer;
          },
        },
      };
    };
    const holdings = (mints: Array<[string, number]>) => ({
      ok: true,
      fetched_at: 1_796_000_000,
      total_holdings: mints.length,
      holdings: mints.map(([mint, v], i) => ({ mint, symbol: `T${i}`, name: null, value_usd: v, price_usd: null })),
    });
    const post = (addr: string) => {
      const body = JSON.stringify({ address: addr });
      return {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": String(body.length) },
        body,
      };
    };
    const wget = (e: Record<string, unknown>, addr = WALLET) =>
      app.request("/api/wallet", post(addr), { ...env, WALLET_LIMITER: allow, ...e });

    it("ranks tracked holdings by expected loss, keeps the rest as not tracked, and matches the token API", async () => {
      const untracked = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
      const e = engine(
        holdings([
          [untracked, 500],
          [demo.trained as string, 200],
        ]),
      );
      const res = await wget({ ENGINE: e.rpc });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("private, max-age=60");
      // biome-ignore lint/suspicious/noExplicitAny: untyped JSON body in a test
      const body: any = await res.json();
      expect(e.calls).toEqual([WALLET]);
      expect(body.synthetic).toBe(false);
      expect(body.rows.map((r: { status: string }) => r.status)).toEqual(["ok", "not_tracked"]);
      const token = await json(`/api/token/${demo.trained}`);
      const row = body.rows[0];
      expect(row.h).toBe(token.model.loss_head);
      expect(row.el_usd).toBeCloseTo(200 * token.losses.el_frac, 2);
      expect(row.tail_usd).toBeCloseTo(200 * token.losses.lgd, 2);
      expect(body.totals).toMatchObject({ tracked: 1, tracked_value_usd: 200 });
      expect(body.label).toBe("Rug Actuary estimate");
      expect(body.attribution).toContain("CoinGecko");
    });

    it("says why when the engine is out of budget or unavailable, never a 200 with an empty wallet", async () => {
      const budget = await wget({ ENGINE: engine({ ok: false, reason: "budget" }).rpc });
      expect(budget.status).toBe(503);
      expect(((await budget.json()) as { error: { code: string } }).error.code).toBe("budget");
      expect((await wget({ ENGINE: engine({ nonsense: true }).rpc })).status).toBe(503);
      expect((await wget({ ENGINE: undefined })).status).toBe(503);
    });

    it("never calls the engine in replay mode", async () => {
      const e = engine(holdings([]));
      const res = await wget({ ENGINE: e.rpc, MODE: "replay" });
      expect(res.status).toBe(503);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("replay");
      expect(e.calls).toEqual([]);
    });

    it("rejects a bad address before calling the engine, and rate-limits per IP", async () => {
      const e = engine(holdings([]));
      expect((await wget({ ENGINE: e.rpc }, "not-an-address")).status).toBe(400);
      expect(e.calls).toEqual([]);
      const deny = { limit: async () => ({ success: false }) };
      const limited = await wget({ ENGINE: e.rpc, WALLET_LIMITER: deny });
      expect(limited.status).toBe(429);
      expect(e.calls).toEqual([]);
      // no limiter binding in live: fail closed
      expect((await app.request("/api/wallet", post(WALLET), { ...env, ENGINE: e.rpc })).status).toBe(429);
      // no body / not JSON / extra fields: 400 before the engine
      expect(
        (await app.request("/api/wallet", { method: "POST" }, { ...env, WALLET_LIMITER: allow, ENGINE: e.rpc })).status,
      ).toBe(400);
      const extra = JSON.stringify({ address: WALLET, x: 1 });
      expect(
        (
          await app.request(
            "/api/wallet",
            { method: "POST", headers: { "content-length": String(extra.length) }, body: extra },
            { ...env, WALLET_LIMITER: allow, ENGINE: e.rpc },
          )
        ).status,
      ).toBe(400);
      expect(e.calls).toEqual([]);
    });
  });
});

describe("first-look base rate over D1", () => {
  it("counts resolved 24 h records committed at hour 1 (confirmed commits only)", async () => {
    const { resetFirstLookMemo } = await import("./first-look");
    resetFirstLookMemo();
    const { db, raw } = sqliteD1();
    const ins = (table: string, row: Record<string, SQLInputValue>) => {
      const cols = Object.keys(row);
      raw
        .prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
        .run(...Object.values(row));
    };
    ins("batches", {
      batch_id: "b1",
      kind: "commit",
      created_at: 1,
      n: 1,
      memo: "m",
      status: "confirmed",
      block_time: 1,
    });
    ins("batches", { batch_id: "b2", kind: "commit", created_at: 1, n: 1, memo: "m", status: "pending" });
    // 3 hour-1 24 h records (2 dead), one 72 h record, one hour-6 record, one in an unconfirmed batch, one unresolved
    const rows: Array<[string, string, number, number, string | null, number]> = [
      ["a", "b1", 1, 24, "dead", 1],
      ["b", "b1", 1, 24, "dead", 1],
      ["c", "b1", 1, 24, "alive", 0],
      ["d", "b1", 1, 72, "dead", 1],
      ["e", "b1", 6, 24, "dead", 1],
      ["f", "b2", 1, 24, "dead", 1],
      ["g", "b1", 1, 24, null, 0],
    ];
    for (const [id, batch, off, h, status, died] of rows) {
      ins("predictions", {
        id,
        batch_id: batch,
        pool_address: `p${id}`,
        t0: 1,
        offset_h: off,
        h,
        status: "committed",
        model_hash: "0".repeat(64),
        feature_version: "F1",
        label_version: "L1",
        p_death: 0.4,
        el_frac: 0,
        lgd: 0,
        price_t0: 1,
        reserve_t0: 1,
        record_jcs: "{}",
        leaf_hash: "00",
      });
      if (status)
        ins("outcomes", {
          prediction_id: id,
          label_version: "L1",
          h,
          status,
          died,
          death_time: null,
          resolved_at: 2,
          resolve_batch_id: "r",
        });
    }
    const engine = {
      firstLook: async () => ({
        ok: true,
        fetched_at: 1,
        pools: [
          {
            address: "2RYivmd6dVWV446RGksBMFWX4CJgonkUWeZd5s3k1nFc",
            dex: "pumpswap",
            quote_mint: null,
            quote_symbol: null,
            created_at: Math.floor(Date.now() / 1000) - 600,
            reserve_usd: null,
            price_usd: null,
            tx_h1: null,
            tx_h6: null,
            vol_h1_usd: null,
            vol_h6_usd: null,
          },
        ],
      }),
    };
    const allow = { limit: async () => ({ success: true }) };
    const res = await app.request(
      "/api/token/9D45aLoVt6eVoRq7119kKp28Msg7AQh8E7T7VRZJpump/first-look",
      {},
      { MODE: "live", DB: db, PUBLIC: bucket(), ENGINE: engine, WALLET_LIMITER: allow, API_LIMITER: allow },
    );
    expect(res.status).toBe(200);
    // biome-ignore lint/suspicious/noExplicitAny: untyped JSON body in a test
    const body: any = await res.json();
    expect(body.base_rate).toMatchObject({ n: 3, dead: 2, rate: null });
    resetFirstLookMemo();
  });
});

describe("level record counts over D1", () => {
  it("counts resolved records of one hash and head inside the band, confirmed resolve batches only", async () => {
    const { db, raw } = sqliteD1();
    const ins = (table: string, row: Record<string, SQLInputValue>) => {
      const cols = Object.keys(row);
      raw
        .prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
        .run(...Object.values(row));
    };
    ins("batches", { batch_id: "r1", kind: "resolve", created_at: 1, n: 1, memo: "m", status: "confirmed" });
    ins("batches", { batch_id: "r2", kind: "resolve", created_at: 1, n: 1, memo: "m", status: "pending" });
    const H = "a".repeat(64);
    // in band (2 dead, 1 alive), other hash, other head, out of band, unresolvable, unconfirmed resolve batch
    const rows: Array<[string, string, number, number, string, string]> = [
      ["a", H, 24, 0.2, "dead", "r1"],
      ["b", H, 24, 0.21, "dead", "r1"],
      ["c", H, 24, 0.19, "alive", "r1"],
      ["d", "b".repeat(64), 24, 0.2, "dead", "r1"],
      ["e", H, 72, 0.2, "dead", "r1"],
      ["f", H, 24, 0.5, "dead", "r1"],
      ["g", H, 24, 0.2, "unresolvable", "r1"],
      ["h", H, 24, 0.2, "dead", "r2"],
    ];
    for (const [id, hash, h, p, status, rb] of rows) {
      ins("predictions", {
        id,
        batch_id: "c1",
        pool_address: `p${id}`,
        t0: 1,
        offset_h: 1,
        h,
        status: "committed",
        model_hash: hash,
        feature_version: "F1",
        label_version: "L1",
        p_death: p,
        el_frac: 0,
        lgd: 0,
        price_t0: 1,
        reserve_t0: 1,
        record_jcs: "{}",
        leaf_hash: "00",
      });
      ins("outcomes", {
        prediction_id: id,
        label_version: "L1",
        h,
        status,
        died: status === "dead" ? 1 : 0,
        death_time: null,
        resolved_at: 2,
        resolve_batch_id: rb,
      });
    }
    const src = d1TokenSource(db, bucket());
    expect(await src.levelCounts(H, 24, 0.175, 0.225)).toEqual({ n: 3, dead: 2 });
  });
});

describe("wallet limiter key", () => {
  it("keeps IPv4 and groups IPv6 by /64", async () => {
    const { limiterKeyOf } = await import("./wallet");
    expect(limiterKeyOf("203.0.113.7")).toBe("203.0.113.7");
    expect(limiterKeyOf("2001:db8:abcd:12:1:2:3:4")).toBe("2001:db8:abcd:12::/64");
    expect(limiterKeyOf("2001:DB8:ABCD:0012::9")).toBe("2001:db8:abcd:12::/64");
    expect(limiterKeyOf("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(limiterKeyOf("unknown")).toBe("unknown");
  });
});
