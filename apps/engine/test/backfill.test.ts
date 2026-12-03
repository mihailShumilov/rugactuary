import { introspectWorkflowInstance } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import type { AcquireResult, Gate } from "@rug-actuary/coingecko";
import {
  backfillT0,
  buildPredictionRecord,
  canonicalize,
  computeFeatures,
  DatasetRow,
  featuresCanonicalJson,
  featuresSha256,
  windowEnd,
} from "@rug-actuary/core";
import { beforeEach, describe, expect, it } from "vitest";
import { runCappedGate } from "../src/backfill/budget";
import { type BackfillDeps, discoverSlice } from "../src/backfill/discover";
import { BackfillParams, checkWindow, estimateCredits } from "../src/backfill/params";
import { processBackfillPool } from "../src/backfill/pool";
import { makeClient } from "../src/collector/cg";
import { exportDataset } from "../src/dataset/export";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const addr = (tag: string, i: number) => `${tag}${B58[i % 58]}${"1".repeat(43 - tag.length)}`;
const SOL = "So11111111111111111111111111111111111111112";
const OTHERQ = "Other11111111111111111111111111111111111111";
const DEV = addr("Dev", 1);
const H = 3600;
const iso = (t: number) => new Date(t * 1000).toISOString().replace(".000Z", "Z");
const realNow = () => Math.floor(Date.now() / 1000);
const okGate: Gate = { acquire: async () => ({ ok: true }) as AcquireResult, record: async () => {} };
const ADMIN = { authorization: "Bearer test-admin-token-0123456789-abcdefgh", "content-type": "application/json" };

type Route = (url: URL) => unknown;
function fakeFetch(route: Route, calls: string[]) {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    calls.push(url.pathname + url.search);
    const body = route(url);
    if (typeof body === "number") return new Response("err", { status: body });
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
}

function deps(route: Route, calls: string[], gate: Gate = okGate, now = realNow): BackfillDeps {
  return {
    db: env.DB,
    raw: env.RAW,
    cg: makeClient({ apiKey: "test-key", gate, raw: env.RAW, fetchImpl: fakeFetch(route, calls) }),
    now,
    log: () => {},
  };
}

async function insertRun(runId: string, cap = 10_000, status = "running", minVol: number | null = null) {
  await env.DB.prepare(
    `INSERT OR REPLACE INTO backfill_runs (run_id, created_at, updated_at, status, params_json, credit_cap, credits_used, min_vol_6h_usd)
     VALUES (?, 0, 0, ?, '{}', ?, 0, ?)`,
  )
    .bind(runId, status, cap, minVol)
    .run();
}

function megaItem(address: string, created: number, quote = SOL, base = addr("Base", 0), dex = "pumpswap") {
  return {
    id: `solana_${address}`,
    type: "pool",
    attributes: { address, pool_created_at: iso(created), reserve_in_usd: "12.5" },
    relationships: {
      base_token: { data: { id: `solana_${base}`, type: "token" } },
      quote_token: { data: { id: `solana_${quote}`, type: "token" } },
      dex: { data: { id: dex, type: "dex" } },
    },
  };
}

const params = (o: Partial<BackfillParams> = {}) =>
  BackfillParams.parse({ created_from: 1, created_to: 2, credit_cap: 1000, ...o });

beforeEach(async () => {
  for (const t of ["backfill_runs", "backfill_pools", "backfill_points", "backfill_labels", "backfill_progress"])
    await env.DB.prepare(`DELETE FROM ${t}`).run();
});

describe("run-capped gate", () => {
  it("books credits on the run row, refuses beyond the cap and after a stop request, refunds gate refusals", async () => {
    await insertRun("bf-gate", 2);
    const g = runCappedGate(okGate, env.DB, "bf-gate");
    expect(await g.acquire("backfill", 1)).toEqual({ ok: true });
    expect(await g.acquire("backfill", 1)).toEqual({ ok: true });
    expect(await g.acquire("backfill", 1)).toEqual({ ok: false, budgetExceeded: "run_cap" });

    await insertRun("bf-gate2", 10);
    const refusing: Gate = {
      acquire: async () => ({ ok: false, budgetExceeded: "daily_reserved" }),
      record: async () => {},
    };
    expect(await runCappedGate(refusing, env.DB, "bf-gate2").acquire("backfill", 1)).toEqual({
      ok: false,
      budgetExceeded: "daily_reserved",
    });
    const used = await env.DB.prepare("SELECT credits_used FROM backfill_runs WHERE run_id = 'bf-gate2'").first();
    expect(used).toEqual({ credits_used: 0 });

    await env.DB.prepare("UPDATE backfill_runs SET status = 'stopping' WHERE run_id = 'bf-gate2'").run();
    expect(await runCappedGate(okGate, env.DB, "bf-gate2").acquire("backfill", 1)).toEqual({
      ok: false,
      budgetExceeded: "stop_requested",
    });
  });
});

describe("discoverSlice", () => {
  it("keeps statically in-scope pools created in the slice hour, samples by seed, and never lists a done slice again", async () => {
    await insertRun("bf-d");
    const now = realNow();
    const slice = Math.floor((now - 100 * H) / H) * H;
    const items = [
      ...Array.from({ length: 20 }, (_, i) => megaItem(addr("Pa", i), slice + 60 * i)),
      megaItem(addr("Pb", 1), slice + 100, OTHERQ), // quote out of scope
      megaItem(addr("Pb", 2), slice + 200, SOL, SOL), // base is a major
      megaItem(addr("Pb", 3), slice - 10), // previous hour
    ];
    const calls: string[] = [];
    const route: Route = (u) => {
      expect(u.pathname).toBe("/api/v3/onchain/pools/megafilter");
      expect(u.searchParams.get("reserve_in_usd_min")).toBeNull(); // nothing observed after t0 selects pools
      const page = Number(u.searchParams.get("page"));
      return { data: page === 1 ? items.slice(0, 20) : items.slice(20) };
    };
    // A pool the forward collector already tracks is never sampled (disjoint populations).
    const tracked = addr("Pa", 3);
    await env.DB.prepare(
      `INSERT INTO pools (pool_address, dex_id, base_mint, quote_mint, quote_kind, created_at, first_seen_at, source)
       VALUES (?, 'pumpswap', ?, ?, 'SOL', ?, ?, 'forward')`,
    )
      .bind(tracked, addr("Base", 0), SOL, slice, slice)
      .run();
    const p = params({ per_slice: 19 });
    const r = await discoverSlice(
      deps(route, calls, okGate, () => now),
      "bf-d",
      p,
      slice,
      "pumpswap",
    );
    expect(r).toEqual({ kind: "done", listed: 23, candidates: 20, sampled: 19, pages: 2, truncated: false });
    const hourMin = Number(new URL(`https://x${calls[0]}`).searchParams.get("pool_created_hour_min"));
    expect(hourMin).toBeCloseTo((now - slice - H) / H, 2);
    const rows = await env.DB.prepare("SELECT pool_address, status FROM backfill_pools").all();
    expect(rows.results).toHaveLength(19);
    expect(rows.results.some((x) => (x as { pool_address: string }).pool_address === tracked)).toBe(false);
    await env.DB.prepare("DELETE FROM pools").run();
    expect(rows.results.every((x) => (x as { status: string }).status === "pending")).toBe(true);

    expect(
      await discoverSlice(
        deps(route, calls, okGate, () => now),
        "bf-d",
        p,
        slice,
        "pumpswap",
      ),
    ).toEqual({
      kind: "skipped_done",
    });
    expect(calls).toHaveLength(2);
  });

  it("stops on a budget refusal without marking the slice done", async () => {
    await insertRun("bf-cap", 0);
    const gate = runCappedGate(okGate, env.DB, "bf-cap");
    const r = await discoverSlice(
      deps(() => ({ data: [] }), [], gate),
      "bf-cap",
      params(),
      1_796_256_000,
      "pumpswap",
    );
    expect(r).toEqual({ kind: "stop", reason: "budget:run_cap" });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM backfill_progress").first()).toEqual({ n: 0 });
  });
});

/** A pool that traded for 30 h after creation (one $100 trade every 2 min, price 1), then went silent. */
function poolRoute(created: number, base: string, o: { active?: boolean; maxTo?: (to: number) => void } = {}) {
  const active = o.active ?? true;
  const first = Math.floor(created / H) * H;
  const trades = active
    ? Array.from({ length: 900 }, (_, i) => {
        const ts = created + 60 + i * 120;
        const buy = i % 2 === 0;
        return {
          id: `tr${i}`,
          type: "trade",
          attributes: {
            block_number: 1000 + i,
            block_timestamp: iso(ts),
            tx_from_address: i % 7 === 0 ? DEV : addr("W", i),
            kind: buy ? "buy" : "sell",
            from_token_address: buy ? SOL : base,
            to_token_address: buy ? base : SOL,
            price_from_in_usd: buy ? "150" : "1.0",
            price_to_in_usd: buy ? "1.0" : "150",
            volume_in_usd: "100",
            is_anomalous: false,
          },
        };
      })
    : [];
  const candles: number[][] = [];
  if (active) for (let k = 0; k <= 31; k++) candles.push([first + k * H, 1, 1, 1, 1, 3000]);
  return (u: URL) => {
    if (u.pathname.includes("/ohlcv/hour")) {
      expect(u.searchParams.get("currency")).toBe("usd");
      expect(u.searchParams.get("include_empty_intervals")).toBe("true");
      return { data: { attributes: { ohlcv_list: [...candles].reverse() } } };
    }
    if (u.pathname.endsWith("/trades/range")) {
      const from = Number(u.searchParams.get("from"));
      const to = Number(u.searchParams.get("to"));
      o.maxTo?.(to);
      const page = trades.filter((t) => {
        const ts = Date.parse(t.attributes.block_timestamp) / 1000;
        return ts >= from && ts <= to;
      });
      return { data: page.reverse(), meta: { next_cursor: null } };
    }
    if (u.pathname.endsWith("/info"))
      return {
        data: {
          attributes: {
            gt_score: 50,
            developer_address: DEV,
            gt_category_ids: ["pump-fun"],
            launchpad_details: { completed: true },
          },
        },
      };
    if (u.pathname.endsWith("/liquidity_events")) return { data: [], meta: { next_cursor: null } };
    throw new Error(`unexpected ${u.pathname}`);
  };
}

async function insertPool(pool: string, created: number, base: string) {
  await env.DB.prepare(
    `INSERT INTO backfill_pools (pool_address, slice_start, dex_id, base_mint, quote_mint, quote_kind, created_at,
       discovered_at, run_id, status, updated_at) VALUES (?, ?, 'pumpswap', ?, ?, 'SOL', ?, ?, 'bf-p', 'pending', ?)`,
  )
    .bind(pool, Math.floor(created / H) * H, base, SOL, created, created, created)
    .run();
}

describe("processBackfillPool", () => {
  it("reconstructs point-in-time state from OHLCV + trades ≤ t0, scopes, features and labels per matured head", async () => {
    await insertRun("bf-p", 10_000, "running", 1_000);
    const now = realNow();
    const created = now - 100 * H - 123;
    const pool = addr("Pq", 1);
    const base = addr("Base", 1);
    await insertPool(pool, created, base);
    const calls: string[] = [];
    let maxTo = 0;
    const route = poolRoute(created, base, { maxTo: (to) => (maxTo = Math.max(maxTo, to)) });
    const p = params();
    const r = await processBackfillPool(deps(route, calls), "bf-p", p, 1_000, pool);
    expect(r).toMatchObject({ kind: "featured", inScope: 3, labels: 6 });

    // Offsets 1, 6, 24 pass the candle pre-screen; 72 (silent) is dropped before any trades call.
    expect(maxTo).toBe(backfillT0(created, 24)); // trades never fetched beyond the largest candidate t0
    const points = (
      await env.DB.prepare(
        "SELECT offset_h, t0, in_scope, scope_reason, trades_6h, price_t0, features_json FROM backfill_points ORDER BY offset_h",
      ).all<{
        offset_h: number;
        t0: number;
        in_scope: number;
        scope_reason: string | null;
        trades_6h: number | null;
        price_t0: number | null;
        features_json: string | null;
      }>()
    ).results;
    expect(points.map((x) => [x.offset_h, x.in_scope, x.scope_reason])).toEqual([
      [1, 1, null],
      [6, 1, null],
      [24, 1, null],
      [72, 0, "prescreen"],
    ]);
    expect(points[0]?.t0).toBe(backfillT0(created, 1));
    const f6 = JSON.parse(points[1]?.features_json ?? "{}") as Record<string, number | null>;
    expect(f6.reserve_t0_log).toBeNull(); // reserve unobserved for a past t0
    expect(f6.gt_category_pumpfun).toBeNull(); // current-state tokenInfo signals are not used
    expect(f6.dev_sells_n).not.toBeNull(); // the deployer address is
    expect(f6.trades_last_6h).toBe(180);

    const labels = (
      await env.DB.prepare(
        "SELECT offset_h, h, e, status, strict_l1, death_reason, label_version FROM backfill_labels ORDER BY offset_h, h",
      ).all<{
        offset_h: number;
        h: number;
        e: number;
        status: string;
        strict_l1: string;
        death_reason: string | null;
      }>()
    ).results;
    expect(labels.map((l) => [l.offset_h, l.h, l.status, l.strict_l1, l.death_reason])).toEqual([
      [1, 24, "alive", "unresolvable:reserve", null],
      [1, 72, "dead", "dead", "inactive"],
      [6, 24, "alive", "unresolvable:reserve", null],
      [6, 72, "dead", "dead", "inactive"],
      [24, 24, "dead", "dead", "inactive"],
      [24, 72, "dead", "dead", "inactive"],
    ]);
    expect(labels[0]?.e).toBe(windowEnd(backfillT0(created, 1), 24));

    // Idempotent: a done/featured pool with nothing matured makes no call.
    const before = calls.length;
    expect(await processBackfillPool(deps(route, calls), "bf-p", p, 1_000, pool)).toEqual({
      kind: "featured",
      reason: "not_matured",
    });
    expect(calls).toHaveLength(before);

    // Export: the six labelled rows, flagged backfill, valid rug-actuary-rows/v1.
    const out = await exportDataset(env.DB, env.RAW, now);
    expect(out).toMatchObject({ forward: 0, backfill: 6 });
    const obj = await env.RAW.get(out.key);
    const text = await new Response((obj as R2ObjectBody).body.pipeThrough(new DecompressionStream("gzip"))).text();
    const rows = text
      .trim()
      .split("\n")
      .map((l) => DatasetRow.parse(JSON.parse(l)));
    expect(rows.every((x) => x.source === "backfill" && x.s === x.t0 && x.model === null)).toBe(true);
    const first = rows[0];
    expect(first?.source === "backfill" && first.provenance.raw_keys.length).toBeGreaterThan(0);
  });

  it("spends one OHLCV call on a pool that never traded and writes no rows", async () => {
    await insertRun("bf-p", 10_000);
    const now = realNow();
    const created = now - 90 * H;
    const pool = addr("Pq", 2);
    const base = addr("Base", 2);
    await insertPool(pool, created, base);
    const calls: string[] = [];
    const r = await processBackfillPool(
      deps(poolRoute(created, base, { active: false }), calls),
      "bf-p",
      params(),
      null,
      pool,
    );
    expect(r).toMatchObject({ kind: "done", inScope: 0, labels: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("/ohlcv/hour");
  });

  it("applies the reserve proxy exactly from trades ≤ t0", async () => {
    await insertRun("bf-p", 10_000);
    const now = realNow();
    const created = now - 100 * H;
    const pool = addr("Pq", 3);
    const base = addr("Base", 3);
    await insertPool(pool, created, base);
    // Proxy above the $18,000 a full 6 h window holds: offset 1 (≤ 2 candles) fails the 50 % pre-screen, offsets
    // 6 and 24 pass it (6 × $3,000) and the exact check from trades drops them.
    const r = await processBackfillPool(deps(poolRoute(created, base), []), "bf-p", params(), 20_000, pool);
    expect(r).toMatchObject({ kind: "done", inScope: 0 });
    const reasons = (
      await env.DB.prepare("SELECT scope_reason FROM backfill_points ORDER BY offset_h").all<{ scope_reason: string }>()
    ).results.map((x) => x.scope_reason);
    expect(reasons).toEqual(["prescreen", "reserve_proxy", "reserve_proxy", "prescreen"]);
  });

  it("stops the run on a budget refusal and skips a pool after repeated OHLCV errors", async () => {
    await insertRun("bf-p", 0);
    const now = realNow();
    const pool = addr("Pq", 4);
    await insertPool(pool, now - 100 * H, addr("Base", 4));
    const capped = runCappedGate(okGate, env.DB, "bf-p");
    expect(
      await processBackfillPool(
        deps(() => ({}), [], capped),
        "bf-p",
        params(),
        null,
        pool,
      ),
    ).toEqual({
      kind: "stop",
      reason: "budget:run_cap",
    });
    await insertRun("bf-p", 100);
    const fail = deps(() => 404 as unknown, []);
    // A failed OHLCV call is a pool error; the 3rd error skips the pool.
    const results = [];
    for (let i = 0; i < 3; i++) results.push(await processBackfillPool(fail, "bf-p", params(), null, pool));
    expect(results.at(-1)).toEqual({ kind: "skipped", reason: "ohlcv:http_404" });
  }, 60_000);
});

describe("forward rows in the export", () => {
  it("joins committed records, outcomes and the committed feature vector; refuses a vector that does not hash", async () => {
    const pool = addr("Fwd", 1);
    const mint = addr("Mint", 1);
    const t0 = 1_796_256_000 + 7 * H;
    const created = t0 - 6 * H;
    const vector = computeFeatures({
      t0,
      offsetH: 6,
      createdAt: created,
      dex: "pumpswap",
      quote: "SOL",
      tokenSignals: null,
      baseMint: mint,
      developer: null,
      reserveT0: 30_000,
      trades: [],
      liquidityEvents: [],
      liquidityComplete: true,
      snapshots: [],
    });
    const fJson = featuresCanonicalJson(vector);
    const rec = buildPredictionRecord(
      {
        batch: "c-test",
        pool,
        mint,
        dex: "pumpswap",
        quote: "SOL",
        t0,
        offsetH: 6,
        model: "a".repeat(64),
        fv: "F1",
        lv: "L1",
        featuresSha256: await featuresSha256(vector),
        gtScoreT0: null,
        priceT0: 0.001,
        reserveT0: 30_000,
      },
      24,
      { pDeath: 0.2, pA: 0.2, pB: null, lgd: 0.9, elFrac: 0.2 },
    );
    const s = t0 + 900;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO pools (pool_address, dex_id, base_mint, quote_mint, quote_kind, created_at, first_seen_at, source)
         VALUES (?, 'pumpswap', ?, ?, 'SOL', ?, ?, 'forward')`,
      ).bind(pool, mint, SOL, created, created),
      env.DB.prepare(
        "INSERT INTO batches (batch_id, kind, created_at, n, memo, status, block_time) VALUES ('c-test', 'commit', ?, 1, 'm', 'confirmed', ?)",
      ).bind(s, s),
      env.DB.prepare(
        `INSERT INTO predictions (id, batch_id, pool_address, t0, offset_h, h, status, model_hash, feature_version,
           label_version, p_death, el_frac, lgd, price_t0, reserve_t0, record_jcs, leaf_hash)
         VALUES ('c-test:P:24', 'c-test', ?, ?, 6, 24, 'committed', ?, 'F1', 'L1', 0.2, 0.2, 0.9, 0.001, 30000, ?, 'x')`,
      ).bind(pool, t0, "a".repeat(64), canonicalize(rec)),
      env.DB.prepare(
        `INSERT INTO outcomes (prediction_id, label_version, h, status, died, death_reason, end_price_ratio, resolved_at, resolve_batch_id)
         VALUES ('c-test:P:24', 'L1', 24, 'dead', 1, 'price', 0.05, ?, 'r-test')`,
      ).bind(s + 30 * H),
      env.DB.prepare("INSERT INTO features (pool_address, t0, feature_version, json) VALUES (?, ?, 'F1', ?)").bind(
        pool,
        t0,
        fJson,
      ),
    ]);
    const out = await exportDataset(env.DB, env.RAW, realNow());
    expect(out).toMatchObject({ forward: 1, skipped: {} });
    const text = await new Response(
      ((await env.RAW.get(out.key)) as R2ObjectBody).body.pipeThrough(new DecompressionStream("gzip")),
    ).text();
    const row = DatasetRow.parse(JSON.parse(text.trim().split("\n")[0] ?? "{}"));
    expect(row).toMatchObject({ source: "forward", s, e: windowEnd(s, 24), status: "dead", loss_frac: 0.95, p_a: 0.2 });

    await env.DB.prepare("UPDATE features SET json = ? WHERE pool_address = ?")
      .bind(fJson.replace("6", "7"), pool)
      .run();
    expect((await exportDataset(env.DB, env.RAW, realNow())).skipped).toEqual({ "forward:features_mismatch": 1 });
    await env.DB.batch(
      ["pools", "batches", "predictions", "outcomes", "features"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
    );
  });
});

describe("admin /backfill", () => {
  const post = (path: string, body: unknown) =>
    exports.default.fetch(`http://engine/admin${path}`, { method: "POST", headers: ADMIN, body: JSON.stringify(body) });
  const now = realNow();
  const win = { created_from: now - 150 * H, created_to: now - 80 * H };

  it("refuses a run without an explicit credit cap, outside the listing window, or without forward snapshots", async () => {
    expect((await post("/backfill", win)).status).toBe(400); // credit_cap defaults to 0 (§6.3)
    expect((await post("/backfill", { ...win, created_from: now - 200 * H, credit_cap: 100 })).status).toBe(400);
    expect((await post("/backfill", { ...win, created_to: now - 10 * H, credit_cap: 100 })).status).toBe(400);
    const auto = await post("/backfill", { ...win, credit_cap: 100 });
    expect(auto.status).toBe(409);
  });

  it("dry run returns the proxy and a credit estimate without writing anything", async () => {
    const res = await post("/backfill", {
      ...win,
      credit_cap: 20_000,
      reserve_proxy: { mode: "fixed", min_vol_6h_usd: 5000 },
      dry_run: true,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { estimate: { pools: number; expected_credits: number } };
    expect(body.estimate.pools % 30).toBe(0);
    expect(body.estimate.pools).toBeGreaterThanOrEqual(70 * 30);
    expect(body.estimate.expected_credits).toBeGreaterThan(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM backfill_runs").first()).toEqual({ n: 0 });
  });

  it("does not start without a CoinGecko key; status and stop of unknown runs", async () => {
    const res = await post("/backfill", { ...win, credit_cap: 100, reserve_proxy: { mode: "none" } });
    expect(res.status).toBe(503);
    const st = await exports.default.fetch("http://engine/admin/backfill/bf-none", { headers: ADMIN });
    expect(st.status).toBe(404);
    expect((await post("/backfill/bf-none/stop", {})).status).toBe(409);
  });

  it("exports the dataset on demand", async () => {
    const res = await post("/dataset/export", {});
    expect(res.status).toBe(200);
    expect(((await res.json()) as { key: string }).key).toMatch(/^datasets\/F1\/L1\/\d{4}-\d{2}-\d{2}\.jsonl\.gz$/);
  });
});

describe("params", () => {
  it("validates the window and estimates credits", () => {
    const now = 1_796_256_000;
    expect(() =>
      checkWindow(params({ created_from: now - 100 * H, created_to: now - 30 * H, credit_cap: 1 }), now),
    ).not.toThrow();
    expect(() =>
      checkWindow(params({ created_from: now - 100 * H, created_to: now - 30 * H, credit_cap: 0 }), now),
    ).toThrow(/credit_cap/);
    const e = estimateCredits(params({ created_from: now - 156 * H, created_to: now - 30 * H }));
    expect(e.hours).toBe(126);
    expect(e.pools).toBe(126 * 2 * 15);
  });
});

describe("BackfillWorkflow orchestration (steps mocked: no CoinGecko call)", () => {
  const T = 1_796_256_000;
  const runParams = { created_from: T, created_to: T + H, dexes: ["pumpswap"], credit_cap: 100 };
  async function createRunRow(runId: string) {
    await env.DB.prepare(
      `INSERT INTO backfill_runs (run_id, created_at, updated_at, status, params_json, credit_cap, credits_used)
       VALUES (?, 0, 0, 'running', ?, 100, 0)`,
    )
      .bind(runId, JSON.stringify(BackfillParams.parse(runParams)))
      .run();
  }

  it("stops the run at the first budget refusal", async () => {
    await createRunRow("bf-wf-stop");
    await using instance = await introspectWorkflowInstance(env.BACKFILL, "bf-wf-stop");
    await instance.modify(async (m) => {
      await m.mockStepResult({ name: `slice:${T}:pumpswap` }, { kind: "stop", reason: "budget:run_cap" });
    });
    await env.BACKFILL.create({ id: "bf-wf-stop", params: { run_id: "bf-wf-stop" } });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ stopped: "budget:run_cap" });
    const run = await env.DB.prepare("SELECT status, reason FROM backfill_runs WHERE run_id = 'bf-wf-stop'").first();
    expect(run).toEqual({ status: "stopped", reason: "budget:run_cap" });
  });

  it("finishes after the slices and pools and stores a summary", async () => {
    await createRunRow("bf-wf-done");
    await using instance = await introspectWorkflowInstance(env.BACKFILL, "bf-wf-done");
    await instance.modify(async (m) => {
      await m.mockStepResult({ name: `slice:${T}:pumpswap` }, { kind: "skipped_done" });
      await m.mockStepResult({ name: "list pools" }, []);
    });
    await env.BACKFILL.create({ id: "bf-wf-done", params: { run_id: "bf-wf-done" } });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ done: 0 });
    const run = await env.DB.prepare(
      "SELECT status, summary_json FROM backfill_runs WHERE run_id = 'bf-wf-done'",
    ).first<{ status: string; summary_json: string }>();
    expect(run?.status).toBe("done");
    expect(JSON.parse(run?.summary_json ?? "null")).toHaveProperty("labels");
  });
});
