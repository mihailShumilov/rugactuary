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
  predictionId,
  windowEnd,
} from "@rug-actuary/core";
import { beforeEach, describe, expect, it } from "vitest";
import { BASELINE_WINDOW, baselineHours, baselinePools } from "../src/backfill/baseline";
import { runCappedGate } from "../src/backfill/budget";
import { type BackfillDeps, discoverSlice, probeSlice } from "../src/backfill/discover";
import {
  BackfillParams,
  estimateCredits,
  MAX_WORKFLOW_STEPS,
  offsetRules,
  pilotPreset,
  plannedSteps,
  planRun,
} from "../src/backfill/params";
import { pilotReport } from "../src/backfill/pilot";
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

const fixedRules = (min: number) => offsetRules(JSON.stringify({ mode: "fixed", min_vol_6h_usd: min }));
const noRules = offsetRules(null);

async function insertRun(runId: string, cap = 10_000, status = "running", proxy: unknown = { mode: "none" }) {
  await env.DB.prepare(
    `INSERT OR REPLACE INTO backfill_runs (run_id, created_at, updated_at, status, mode, params_json, credit_cap,
       credits_used, proxy_json) VALUES (?, 0, 0, ?, 'full', '{}', ?, 0, ?)`,
  )
    .bind(runId, status, cap, JSON.stringify(proxy))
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

async function insertForwardPool(pool: string, created: number, firstSeen = created) {
  await env.DB.prepare(
    `INSERT INTO pools (pool_address, dex_id, base_mint, quote_mint, quote_kind, created_at, first_seen_at, source)
     VALUES (?, 'pumpswap', ?, ?, 'SOL', ?, ?, 'forward')`,
  )
    .bind(pool, addr("Base", 0), SOL, created, firstSeen)
    .run();
}

beforeEach(async () => {
  for (const t of [
    "backfill_runs",
    "backfill_pools",
    "backfill_points",
    "backfill_labels",
    "backfill_progress",
    "pools",
  ])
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
      { id: "broken", type: "pool", attributes: {} }, // fails the schema: counted, dropped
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
    await insertForwardPool(tracked, slice);
    const p = params({ per_slice: 19 });
    const r = await discoverSlice(
      deps(route, calls, okGate, () => now),
      "bf-d",
      p,
      slice,
      "pumpswap",
    );
    expect(r).toEqual({ kind: "done", listed: 24, candidates: 20, sampled: 19, pages: 2, truncated: false });
    const hourMin = Number(new URL(`https://x${calls[0]}`).searchParams.get("pool_created_hour_min"));
    expect(hourMin).toBeCloseTo((now - slice - H) / H, 2);
    const rows = await env.DB.prepare("SELECT pool_address, status FROM backfill_pools").all();
    expect(rows.results).toHaveLength(19);
    expect(rows.results.some((x) => (x as { pool_address: string }).pool_address === tracked)).toBe(false);
    expect(rows.results.every((x) => (x as { status: string }).status === "pending")).toBe(true);
    const prog = await env.DB.prepare("SELECT kind, invalid, truncated FROM backfill_progress").first();
    expect(prog).toEqual({ kind: "sample", invalid: 2, truncated: 0 }); // the broken item and the non-base58 quote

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

  it("flags a slice truncated by the page cap", async () => {
    await insertRun("bf-d");
    const now = realNow();
    const slice = Math.floor((now - 100 * H) / H) * H;
    const full = Array.from({ length: 20 }, (_, i) => megaItem(addr("Pc", i), slice + 60 * i));
    const r = await discoverSlice(
      deps(() => ({ data: full }), []),
      "bf-d",
      params({ max_slice_pages: 2 }),
      slice,
      "pumpswap",
    );
    expect(r).toMatchObject({ kind: "done", pages: 2, truncated: true });
    expect(await env.DB.prepare("SELECT truncated FROM backfill_progress").first()).toEqual({ truncated: 1 });
  });

  it("stops on a budget refusal or a 401 without marking the slice done; rethrows a rate wait", async () => {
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
    await insertRun("bf-auth");
    const auth = await discoverSlice(
      deps(() => 401, []),
      "bf-auth",
      params(),
      1_796_256_000,
      "pumpswap",
    );
    expect(auth).toEqual({ kind: "stop", reason: "auth" });
    const waiting: Gate = { acquire: async () => ({ ok: false, retryAfterMs: 10_000_000 }), record: async () => {} };
    await expect(
      discoverSlice(
        deps(() => ({ data: [] }), [], waiting),
        "bf-auth",
        params(),
        1_796_256_000,
        "pumpswap",
      ),
    ).rejects.toThrow(/rate_wait/);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM backfill_progress").first()).toEqual({ n: 0 });
  });

  it("probe: counts forward pools of a forward-covered hour that megafilter no longer returns", async () => {
    await insertRun("bf-probe");
    const now = realNow();
    const hour = Math.floor((now - 40 * H) / H) * H;
    for (let i = 0; i < 4; i++) await insertForwardPool(addr("Fp", i), hour + 60 * i);
    await insertForwardPool(addr("Fp", 9), hour - 60); // previous hour: not counted
    const listed = [0, 1, 2].map((i) => megaItem(addr("Fp", i), hour + 60 * i)); // Fp3 was dropped
    const r = await probeSlice(
      deps(() => ({ data: listed }), []),
      "bf-probe",
      params(),
      hour,
      "pumpswap",
    );
    expect(r).toEqual({ kind: "probe", listed: 3, forwardN: 4, forwardMissing: 1, truncated: false });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM backfill_pools").first()).toEqual({ n: 0 });
    const row = await env.DB.prepare(
      "SELECT slice_key, kind, forward_n, forward_missing FROM backfill_progress",
    ).first();
    expect(row).toEqual({
      slice_key: `probe:bf-probe:forward:${hour}:pumpswap`,
      kind: "probe",
      forward_n: 4,
      forward_missing: 1,
    });
    // Keyed by run: a later run probes the same hour again (loss grows with age).
    await insertRun("bf-probe2");
    const again = await probeSlice(
      deps(() => ({ data: listed }), []),
      "bf-probe2",
      params(),
      hour,
      "pumpswap",
    );
    expect(again).toMatchObject({ kind: "probe", forwardMissing: 1 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM backfill_progress").first()).toEqual({ n: 2 });
  });

  it("baseline_diff: re-lists the ADR 001 window and diffs against the frozen file; the pilot gate uses it", async () => {
    await insertRun("bf-base");
    const now = realNow();
    const baseline = baselineHours();
    expect(baseline).toHaveLength(5); // 09:00–13:00Z slices cover 09:40–13:40Z
    const dropped = new Set(baselinePools("pumpswap", baseline[1] ?? 0).slice(0, 3));
    // Megafilter fake: answers the hour the bracket asks for, 20 per page, minus three dropped pools.
    const route: Route = (u) => {
      const hourMax = Number(u.searchParams.get("pool_created_hour_max"));
      const slice = Math.round((now - hourMax * H) / H) * H;
      const dex = u.searchParams.get("dexes") ?? "";
      const pools = baselinePools(dex, slice).filter((a) => !dropped.has(a));
      const page = Number(u.searchParams.get("page"));
      const created = Math.max(slice, BASELINE_WINDOW.from) + 1;
      return {
        data: pools.slice((page - 1) * 20, page * 20).map((a) => megaItem(a, created, SOL, addr("Base", 0), dex)),
      };
    };
    let total = 0;
    for (const t of baseline)
      for (const dex of ["pumpswap", "meteora-damm-v2"]) {
        const r = await probeSlice(
          deps(route, [], okGate, () => now),
          "bf-base",
          params(),
          t,
          dex,
          "baseline",
        );
        expect(r).toMatchObject({ kind: "probe", truncated: false });
        total += r.kind === "probe" ? r.forwardN : 0;
      }
    expect(total).toBe(497 + 461);
    const pilot = await pilotReport(env.DB, "bf-base");
    expect(pilot?.gates.megafilter_loss).toMatchObject({ value: 3 / 958, n: 958, status: "pass" });
    expect(pilot?.counts).toMatchObject({ probe_baseline_slices: 10, probe_baseline_missing: 3 });
  });

  it("a probe hour listing more than 200 pools is flagged truncated and left out of the loss gate", async () => {
    await insertRun("bf-trunc");
    const t = baselineHours()[2] ?? 0;
    const many = Array.from({ length: 20 }, (_, i) => megaItem(addr("Pt", i), t + 60 * i));
    // 11 full pages then an empty one: the listing completes (not page-truncated) but exceeds 200.
    const r = await probeSlice(
      deps((u) => ({ data: Number(u.searchParams.get("page")) <= 11 ? many : [] }), []),
      "bf-trunc",
      params({ max_slice_pages: 12 }),
      t,
      "pumpswap",
      "baseline",
    );
    expect(r).toMatchObject({ kind: "probe", listed: 220, truncated: true });
    const pilot = await pilotReport(env.DB, "bf-trunc");
    expect(pilot?.gates.megafilter_loss).toMatchObject({ n: 0, status: "insufficient" });
    expect(pilot?.counts.probe_baseline_truncated).toBe(1);
  });
});

/**
 * A pool that traded for 30 h after creation (one $100 trade every 2 min, price 1), then went silent. trades/range
 * pages newest first, 300 per page, cursor = offset.
 */
function poolRoute(
  created: number,
  base: string,
  o: { active?: boolean; maxTo?: (to: number) => void; liqPagesForever?: boolean } = {},
) {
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
      const per = Number(u.searchParams.get("per_page") ?? 300);
      const cur = Number(u.searchParams.get("cursor") ?? 0);
      o.maxTo?.(to);
      const inRange = trades
        .filter((t) => {
          const ts = Date.parse(t.attributes.block_timestamp) / 1000;
          return ts >= from && ts <= to;
        })
        .reverse();
      const next = cur + per < inRange.length ? String(cur + per) : null;
      return { data: inRange.slice(cur, cur + per), meta: { next_cursor: next } };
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
    if (u.pathname.endsWith("/liquidity_events"))
      return o.liqPagesForever
        ? {
            data: [
              {
                id: `le${u.searchParams.get("cursor") ?? 0}`,
                type: "liquidity_event",
                attributes: { block_timestamp: iso(created + 30), kind: "add", volume_in_usd: "500" },
              },
            ],
            meta: { next_cursor: `${Number(u.searchParams.get("cursor") ?? 0) + 1}` },
          }
        : { data: [], meta: { next_cursor: null } };
    throw new Error(`unexpected ${u.pathname}`);
  };
}

async function insertPool(pool: string, created: number, base: string, runId = "bf-p") {
  await env.DB.prepare(
    `INSERT INTO backfill_pools (pool_address, slice_start, dex_id, base_mint, quote_mint, quote_kind, created_at,
       discovered_at, run_id, status, updated_at) VALUES (?, ?, 'pumpswap', ?, ?, 'SOL', ?, ?, ?, 'pending', ?)`,
  )
    .bind(pool, Math.floor(created / H) * H, base, SOL, created, created, runId, created)
    .run();
}

type PointRow = {
  offset_h: number;
  t0: number;
  in_scope: number;
  scope_reason: string | null;
  trades_6h: number | null;
  features_json: string | null;
  proxy_json: string | null;
};
const pointsOf = async (pool: string) =>
  (
    await env.DB.prepare(
      "SELECT offset_h, t0, in_scope, scope_reason, trades_6h, features_json, proxy_json FROM backfill_points WHERE pool_address = ? ORDER BY offset_h",
    )
      .bind(pool)
      .all<PointRow>()
  ).results;

async function readGz(key: string): Promise<DatasetRow[]> {
  const obj = await env.RAW.get(key);
  const text = await new Response((obj as R2ObjectBody).body.pipeThrough(new DecompressionStream("gzip"))).text();
  return text
    .split("\n")
    .filter(Boolean)
    .map((l) => DatasetRow.parse(JSON.parse(l)));
}

describe("processBackfillPool", () => {
  it("reconstructs point-in-time state from OHLCV + trades ≤ t0, scopes, features and labels per matured head", async () => {
    await insertRun("bf-p", 10_000, "running", { mode: "fixed", min_vol_6h_usd: 1_000 });
    const now = realNow();
    const created = now - 100 * H - 123;
    const pool = addr("Pq", 1);
    const base = addr("Base", 1);
    await insertPool(pool, created, base);
    const calls: string[] = [];
    let maxTo = 0;
    const route = poolRoute(created, base, { maxTo: (to) => (maxTo = Math.max(maxTo, to)) });
    const p = params();
    const r = await processBackfillPool(deps(route, calls), "bf-p", p, fixedRules(1_000), pool);
    expect(r).toMatchObject({ kind: "featured", inScope: 3, labels: 6 });

    // Offsets 1, 6, 24 pass the candle pre-screen; 72 (silent) is dropped before any trades call.
    expect(maxTo).toBe(backfillT0(created, 24)); // trades never fetched beyond the largest candidate t0
    const points = await pointsOf(pool);
    expect(points.map((x) => [x.offset_h, x.in_scope, x.scope_reason])).toEqual([
      [1, 1, null],
      [6, 1, null],
      [24, 1, null],
      [72, 0, "prescreen"],
    ]);
    expect(points[0]?.t0).toBe(backfillT0(created, 1));
    expect(JSON.parse(points[1]?.proxy_json ?? "{}")).toMatchObject({
      mode: "fixed",
      offset_h: 6,
      min_vol_6h_usd: 1000,
    });
    const f6 = JSON.parse(points[1]?.features_json ?? "{}") as Record<string, number | null>;
    expect(f6.reserve_t0_log).toBeNull(); // reserve unobserved for a past t0
    expect(f6.gt_category_pumpfun).toBeNull(); // current-state tokenInfo signals are not used
    expect(f6.dev_sells_n).not.toBeNull(); // the deployer address is
    expect(f6.trades_last_6h).toBe(180);
    expect(points[1]?.trades_6h).toBe(180); // chunk boundaries never double-count a trade

    const labels = (
      await env.DB.prepare(
        "SELECT offset_h, h, e, status, strict_l1, death_reason FROM backfill_labels ORDER BY offset_h, h",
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
    const pool0 = await env.DB.prepare("SELECT status, reason, liq_complete FROM backfill_pools").first();
    expect(pool0).toEqual({ status: "featured", reason: null, liq_complete: 1 });

    // Idempotent: a featured pool with nothing matured makes no call.
    const before = calls.length;
    expect(await processBackfillPool(deps(route, calls), "bf-p", p, fixedRules(1_000), pool)).toEqual({
      kind: "featured",
      reason: "not_matured",
    });
    expect(calls).toHaveLength(before);

    // Export: the six rows go to the L1-PI file only, with the strict-L1 status (never "alive").
    const out = await exportDataset(env.DB, env.RAW, now);
    expect(out.forward.rows).toBe(0);
    expect(out.backfill).toMatchObject({ rows: 6 });
    expect(out.backfill.key).toMatch(/^datasets\/F1\/L1-PI\/\d{4}-\d{2}-\d{2}\.jsonl\.gz$/);
    expect(out.forward.key).toMatch(/^datasets\/F1\/L1\//);
    expect(await readGz(out.forward.key)).toEqual([]);
    const rows = await readGz(out.backfill.key);
    expect(rows.every((x) => x.source === "backfill" && x.s === x.t0 && x.model === null)).toBe(true);
    expect(rows.some((x) => x.status === "alive")).toBe(false);
    // The page size changes neither the rows nor the hash of the file (6 rows: short, exact and single-row pages).
    for (const size of [1, 3, 4]) {
      const paged = await exportDataset(env.DB, env.RAW, now, size);
      expect(paged.backfill).toEqual(out.backfill);
      expect(await readGz(paged.backfill.key)).toEqual(rows);
    }
    const r0 = rows[0];
    expect(r0?.source === "backfill" && [r0.status, r0.provenance.status_pi, r0.provenance.strict_l1]).toEqual([
      "unresolvable",
      "alive",
      "unresolvable:reserve",
    ]);
    expect(r0?.source === "backfill" && r0.provenance.proxy).toMatchObject({ mode: "fixed", min_vol_6h_usd: 1000 });

    // Pilot report: measured gates from D1; the unmeasured ones (fixed proxy, no probe) fail.
    const pilot = await pilotReport(env.DB, "bf-p");
    expect(pilot?.counts).toMatchObject({ pools_processed: 1, pools_in_scope: 1, candidate_points: 3, labels: 6 });
    // One pool is far below every minimum n: measured values, but no gate can pass.
    expect(pilot?.gates.scope_share).toMatchObject({ value: 1, n: 1, min_n: 100, status: "insufficient" });
    expect(pilot?.gates.trades_cap).toMatchObject({ value: 0, n: 3, min_n: 40, status: "insufficient" });
    expect(pilot?.gates.unresolvable_ohlcv).toMatchObject({ value: 0, n: 6, status: "insufficient" });
    expect(pilot?.gates.proxy_precision).toMatchObject({ value: null, status: "insufficient" });
    expect(pilot?.gates.megafilter_loss).toMatchObject({ value: null, status: "insufficient" });
    expect(pilot?.verdict).toBe("insufficient");
    expect(pilot?.pass).toBe(false);
    expect(pilot?.diagnostics.developer_null_share).toBe(0);
    const res = await exports.default.fetch("http://engine/admin/backfill/bf-p/pilot", { headers: ADMIN });
    expect(res.status).toBe(200);
  });

  it("trades cap keeps every point up to the last fully read chunk and marks only later points (no look-ahead)", async () => {
    await insertRun("bf-p", 10_000, "running");
    const now = realNow();
    const created = now - 100 * H - 123;
    const base = addr("Base", 5);
    const full = addr("Pq", 5);
    const capped = addr("Pq", 6);
    await insertPool(full, created, base);
    await insertPool(capped, created, base);
    await processBackfillPool(deps(poolRoute(created, base), []), "bf-p", params(), fixedRules(1_000), full);
    // 1 page for [created, t0_1], 1 for [t0_1, t0_6]; the 18 h chunk to t0_24 needs 2 and gets only 1.
    const r = await processBackfillPool(
      deps(poolRoute(created, base), []),
      "bf-p",
      params({ max_trade_pages: 3 }),
      fixedRules(1_000),
      capped,
    );
    expect(r).toMatchObject({ kind: "featured", inScope: 2 });
    const pc = await pointsOf(capped);
    expect(pc.map((x) => [x.offset_h, x.in_scope, x.scope_reason])).toEqual([
      [1, 1, null],
      [6, 1, null],
      [24, 0, "trades_cap"],
      [72, 0, "prescreen"],
    ]);
    // Rows the capped pool keeps are identical to the uncapped pool's: trades after t0 never changed them.
    const pf = await pointsOf(full);
    expect(pc[0]?.features_json).toBe(pf[0]?.features_json);
    expect(pc[1]?.features_json).toBe(pf[1]?.features_json);
    expect(
      await env.DB.prepare("SELECT reason FROM backfill_pools WHERE pool_address = ?").bind(capped).first(),
    ).toEqual({ reason: "trades_cap_partial" });
    const pilot = await pilotReport(env.DB, "bf-p");
    expect(pilot?.gates.trades_cap).toMatchObject({ value: 1 / 6, n: 6, status: "insufficient" });
  });

  it("records an empty OHLCV series, an unavailable proxy offset and capped liquidity paging", async () => {
    await insertRun("bf-p", 10_000);
    const now = realNow();
    const created = now - 100 * H;
    const quiet = addr("Pq", 2);
    await insertPool(quiet, created, addr("Base", 2));
    const calls: string[] = [];
    const r = await processBackfillPool(
      deps(poolRoute(created, addr("Base", 2), { active: false }), calls),
      "bf-p",
      params(),
      noRules,
      quiet,
    );
    expect(r).toMatchObject({ kind: "done", inScope: 0, labels: 0 });
    expect(calls).toHaveLength(1); // one OHLCV call, nothing else
    expect((await pointsOf(quiet)).map((x) => x.scope_reason)).toEqual([
      "ohlcv_empty",
      "ohlcv_empty",
      "ohlcv_empty",
      "ohlcv_empty",
    ]);

    // Auto proxy where only the 6 h offset passed calibration: other offsets are proxy_unavailable, no trades.
    const auto = offsetRules(
      JSON.stringify({
        mode: "auto",
        quantile: 0.1,
        offsets: [1, 6, 24, 72].map((o) => ({
          offsetH: o,
          ok: o === 6,
          minVol6hUsd: o === 6 ? 1000 : null,
          precision: o === 6 ? 0.8 : null,
          recall: 0.9,
        })),
      }),
    );
    const pool = addr("Pq", 7);
    const base = addr("Base", 7);
    await insertPool(pool, created, base);
    const r2 = await processBackfillPool(
      deps(poolRoute(created, base, { liqPagesForever: true }), []),
      "bf-p",
      params({ max_liq_pages: 2 }),
      auto,
      pool,
    );
    expect(r2).toMatchObject({ inScope: 1 });
    expect((await pointsOf(pool)).map((x) => x.scope_reason)).toEqual([
      "proxy_unavailable",
      null,
      "proxy_unavailable",
      "proxy_unavailable",
    ]);
    const row = await env.DB.prepare("SELECT liq_complete FROM backfill_pools WHERE pool_address = ?")
      .bind(pool)
      .first();
    expect(row).toEqual({ liq_complete: 0 }); // lp features NaN; counted by the pilot report
    const f = JSON.parse((await pointsOf(pool))[1]?.features_json ?? "{}") as Record<string, number | null>;
    expect(f.lp_events_n).toBeNull();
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
    const r = await processBackfillPool(deps(poolRoute(created, base), []), "bf-p", params(), fixedRules(20_000), pool);
    expect(r).toMatchObject({ kind: "done", inScope: 0 });
    const reasons = (await pointsOf(pool)).map((x) => x.scope_reason);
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
        noRules,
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
    for (let i = 0; i < 3; i++) results.push(await processBackfillPool(fail, "bf-p", params(), noRules, pool));
    expect(results.at(-1)).toEqual({ kind: "skipped", reason: "ohlcv:http_404" });
  }, 60_000);
});

describe("forward rows in the export", () => {
  it("needs a confirmed resolve batch and an outcome record consistent with e; refuses a vector that does not hash", async () => {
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
    const id = predictionId("c-test", pool, 24);
    const s = t0 + 900;
    const e = windowEnd(s, 24);
    const outcome = (deathTime: number) =>
      canonicalize({
        v: 1,
        kind: "outcome",
        prediction_id: id,
        h: 24,
        status: "dead",
        reason: null,
        died: true,
        death_time: deathTime,
        death_reason: "price",
        end_price: 0.00005,
        end_price_ratio: 0.05,
        end_reserve_usd: null,
        tail_volume_usd: null,
        reserve_observed_at: null,
      });
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO pools (pool_address, dex_id, base_mint, quote_mint, quote_kind, created_at, first_seen_at, source)
         VALUES (?, 'pumpswap', ?, ?, 'SOL', ?, ?, 'forward')`,
      ).bind(pool, mint, SOL, created, created),
      env.DB.prepare(
        "INSERT INTO batches (batch_id, kind, created_at, n, memo, status, block_time) VALUES ('c-test', 'commit', ?, 1, 'm', 'confirmed', ?)",
      ).bind(s, s),
      env.DB.prepare(
        "INSERT INTO batches (batch_id, kind, created_at, n, memo, status, block_time) VALUES ('r-test', 'resolve', ?, 1, 'm', 'pending', NULL)",
      ).bind(s + 30 * H),
      env.DB.prepare(
        `INSERT INTO predictions (id, batch_id, pool_address, t0, offset_h, h, status, model_hash, feature_version,
           label_version, p_death, el_frac, lgd, price_t0, reserve_t0, record_jcs, leaf_hash)
         VALUES (?, 'c-test', ?, ?, 6, 24, 'committed', ?, 'F1', 'L1', 0.2, 0.2, 0.9, 0.001, 30000, ?, 'x')`,
      ).bind(id, pool, t0, "a".repeat(64), canonicalize(rec)),
      env.DB.prepare(
        `INSERT INTO outcomes (prediction_id, label_version, h, status, died, death_reason, end_price_ratio, resolved_at,
           resolve_batch_id, record_jcs) VALUES (?, 'L1', 24, 'dead', 1, 'price', 0.05, ?, 'r-test', ?)`,
      ).bind(id, s + 30 * H, outcome(s + 5 * H)),
      env.DB.prepare("INSERT INTO features (pool_address, t0, feature_version, json) VALUES (?, ?, 'F1', ?)").bind(
        pool,
        t0,
        fJson,
      ),
    ]);
    // The resolve batch is not confirmed yet: no forward row.
    expect((await exportDataset(env.DB, env.RAW, realNow())).forward.rows).toBe(0);
    await env.DB.prepare("UPDATE batches SET status = 'confirmed', block_time = ? WHERE batch_id = 'r-test'")
      .bind(s + 30 * H)
      .run();
    const out = await exportDataset(env.DB, env.RAW, realNow());
    expect(out).toMatchObject({ forward: { rows: 1 }, skipped: {} });
    const [row] = await readGz(out.forward.key);
    expect(row).toMatchObject({ source: "forward", s, e, status: "dead", loss_frac: 0.95, p_a: 0.2 });

    // Pages: six records, one with a bad outcome record, one whose resolve batch is still pending. Every page size
    // gives the same rows in id order, the same hash and the same skip count.
    await env.DB.prepare(
      "INSERT INTO batches (batch_id, kind, created_at, n, memo, status, block_time) VALUES ('r-late', 'resolve', ?, 1, 'm', 'pending', NULL)",
    )
      .bind(s + 30 * H)
      .run();
    const clones = ["p1", "p2", "p3", "p4", "p5"].map((x) => predictionId(`c-test-${x}`, pool, 24));
    await env.DB.batch(
      clones.flatMap((cid, i) => [
        env.DB.prepare(
          `INSERT INTO predictions (id, batch_id, pool_address, t0, offset_h, h, status, model_hash, feature_version,
             label_version, p_death, el_frac, lgd, price_t0, reserve_t0, record_jcs, leaf_hash)
           SELECT ?, batch_id, pool_address, t0, offset_h, h, status, model_hash, feature_version, label_version, p_death,
             el_frac, lgd, price_t0, reserve_t0, record_jcs, leaf_hash FROM predictions WHERE id = ?`,
        ).bind(cid, id),
        env.DB.prepare(
          `INSERT INTO outcomes (prediction_id, label_version, h, status, died, death_reason, end_price_ratio, resolved_at,
             resolve_batch_id, record_jcs) VALUES (?, 'L1', 24, 'dead', 1, 'price', 0.05, ?, ?, ?)`,
        ).bind(
          cid,
          s + 30 * H,
          i === 3 ? "r-late" : "r-test",
          // The second clone keeps the original record, which names another prediction.
          i === 1 ? outcome(s + 5 * H) : outcome(s + 5 * H).replace(id, cid),
        ),
      ]),
    );
    const whole = await exportDataset(env.DB, env.RAW, realNow());
    const wholeRows = await readGz(whole.forward.key);
    expect(wholeRows.map((r) => r.prediction_id)).toEqual([clones[0], clones[2], clones[4], id]);
    expect(whole.skipped).toEqual({ "forward:bad_outcome_record": 1 });
    for (const size of [1, 2, 5]) {
      const paged = await exportDataset(env.DB, env.RAW, realNow(), size);
      expect(paged).toEqual(whole);
      expect(await readGz(paged.forward.key)).toEqual(wholeRows);
    }
    await env.DB.batch(
      clones.flatMap((cid) => [
        env.DB.prepare("DELETE FROM outcomes WHERE prediction_id = ?").bind(cid),
        env.DB.prepare("DELETE FROM predictions WHERE id = ?").bind(cid),
      ]),
    );

    // An outcome record whose death lies outside [s, e] belongs to another window: refused.
    await env.DB.prepare("UPDATE outcomes SET record_jcs = ? WHERE prediction_id = ?")
      .bind(outcome(e + 5 * H), id)
      .run();
    expect((await exportDataset(env.DB, env.RAW, realNow())).skipped).toEqual({ "forward:outcome_window_mismatch": 1 });
    await env.DB.prepare("UPDATE outcomes SET record_jcs = ? WHERE prediction_id = ?")
      .bind(outcome(s + 5 * H), id)
      .run();

    await env.DB.prepare("UPDATE features SET json = ? WHERE pool_address = ?")
      .bind(fJson.replace("6", "7"), pool)
      .run();
    expect((await exportDataset(env.DB, env.RAW, realNow())).skipped).toEqual({ "forward:features_mismatch": 1 });
    await env.DB.batch(
      ["batches", "predictions", "outcomes", "features"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
    );
  });
});

describe("admin /backfill", () => {
  const post = (path: string, body: unknown) =>
    exports.default.fetch(`http://engine/admin${path}`, { method: "POST", headers: ADMIN, body: JSON.stringify(body) });
  const now = realNow();
  const win = { created_from: now - 90 * H, created_to: now - 40 * H };

  it("refuses a run without an explicit credit cap, outside the listing window, or without forward snapshots", async () => {
    expect((await post("/backfill", win)).status).toBe(400); // credit_cap defaults to 0 (§6.3)
    // Older than the 96 h default needs an explicit max_age_h; never above 156 h.
    expect((await post("/backfill", { ...win, created_from: now - 120 * H, credit_cap: 100 })).status).toBe(400);
    expect(
      (await post("/backfill", { ...win, created_from: now - 200 * H, max_age_h: 200, credit_cap: 100 })).status,
    ).toBe(400);
    expect((await post("/backfill", { ...win, created_to: now - 10 * H, credit_cap: 100 })).status).toBe(400);
    expect((await post("/backfill", { ...win, credit_cap: 100, day_cap_frac: 0.85 })).status).toBe(400);
    const auto = await post("/backfill", { ...win, credit_cap: 100 });
    expect(auto.status).toBe(409); // no forward snapshots to calibrate the proxy
  });

  it("dry run returns the plan (forward cutoff trims slices), proxy and credit estimate without writing", async () => {
    await insertForwardPool(addr("Fc", 1), now - 60 * H, now - 60 * H + 30);
    const res = await post("/backfill", {
      ...win,
      credit_cap: 20_000,
      reserve_proxy: { mode: "fixed", min_vol_6h_usd: 5000 },
      loss_probe_hours: 2,
      dry_run: true,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      plan: {
        slices: number;
        trimmed_slices: number;
        forward_cutoff: number;
        probe_hours: number[];
        last_slice: number;
      };
      estimate: { pools: number; expected_credits: number; workflow_steps: number };
      proxy_offsets: unknown;
      pilot_preset: { params: { created_from: number; created_to: number }; plan: { probes: unknown[] } };
    };
    // Cutoff = min(forward created_at, first_seen_at − 2 h): discovery lists pools up to 2 h old.
    expect(body.plan.forward_cutoff).toBe(now - 62 * H + 30);
    expect(body.proxy_offsets).toBeNull(); // fixed proxy: no per-offset calibration
    expect(body.pilot_preset).toMatchObject({
      params: { per_slice: 15, credit_cap: 1500, loss_probe_baseline: true },
      plan: { slices: 16 },
      proxy_error: expect.stringMatching(/no offset passes/),
    });
    expect(body.pilot_preset.params.created_to - body.pilot_preset.params.created_from).toBe(16 * H);
    expect(body.pilot_preset.plan.probes).toHaveLength(5);
    expect(body.plan.last_slice + H).toBeLessThanOrEqual(body.plan.forward_cutoff);
    expect(body.plan.trimmed_slices).toBeGreaterThanOrEqual(19);
    expect(body.plan.probe_hours).toHaveLength(2);
    expect(body.estimate.pools).toBe(body.plan.slices * 2 * 15);
    expect(body.estimate.expected_credits).toBeGreaterThan(0);
    expect(body.estimate.workflow_steps).toBeLessThan(MAX_WORKFLOW_STEPS);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM backfill_runs").first()).toEqual({ n: 0 });
    // A window entirely after the cutoff is refused.
    const late = await post("/backfill", { created_from: now - 50 * H, created_to: now - 40 * H, credit_cap: 100 });
    expect(late.status).toBe(400);
  });

  it("label_only dry run: no window, one OHLCV credit per featured pool", async () => {
    await insertPool(addr("Lo", 1), now - 200 * H, addr("Base", 1));
    await env.DB.prepare("UPDATE backfill_pools SET status = 'featured'").run();
    const res = await post("/backfill", { mode: "label_only", credit_cap: 10, dry_run: true });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { estimate: unknown }).estimate).toMatchObject({
      mode: "label_only",
      featured_pools: 1,
      expected_credits: 1,
    });
  });

  it("does not start without a CoinGecko key; status, stop and reconcile of runs without an instance", async () => {
    const res = await post("/backfill", { ...win, credit_cap: 100, reserve_proxy: { mode: "none" } });
    expect(res.status).toBe(503);
    const st = await exports.default.fetch("http://engine/admin/backfill/bf-none", { headers: ADMIN });
    expect(st.status).toBe(404);
    expect((await post("/backfill/bf-none/stop", {})).status).toBe(409);

    // A row left `running` whose instance no longer exists is finished on status (never blocks new runs).
    await insertRun("bf-orphan");
    const g = await exports.default.fetch("http://engine/admin/backfill/bf-orphan", { headers: ADMIN });
    expect(((await g.json()) as { run: { status: string; reason: string } }).run).toMatchObject({
      status: "stopped",
      reason: "instance_unknown",
    });
    // Stop of a run whose instance is gone finishes the row `stopped` right away.
    await insertRun("bf-orphan2");
    const s = await post("/backfill/bf-orphan2/stop", {});
    expect(await s.json()).toMatchObject({ stopped: true, stopping: false });
    expect(await env.DB.prepare("SELECT status FROM backfill_runs WHERE run_id = 'bf-orphan2'").first()).toEqual({
      status: "stopped",
    });
  });

  it("exports the datasets on demand", async () => {
    const res = await post("/dataset/export", {});
    expect(res.status).toBe(200);
    const body = (await res.json()) as { forward: { key: string }; backfill: { key: string } };
    expect(body.forward.key).toMatch(/^datasets\/F1\/L1\/\d{4}-\d{2}-\d{2}\.jsonl\.gz$/);
    expect(body.backfill.key).toMatch(/^datasets\/F1\/L1-PI\/\d{4}-\d{2}-\d{2}\.jsonl\.gz$/);
  });
});

describe("params", () => {
  const now = 1_796_256_000;
  it("plans the window, trims at the forward cutoff, caps workflow steps and the day-cap fraction", () => {
    const p = params({ created_from: now - 90 * H, created_to: now - 30 * H, credit_cap: 1 });
    expect(planRun(p, now, null).slices).toHaveLength(60);
    const cut = planRun(p, now, now - 50 * H + 10);
    expect(cut.slices).toHaveLength(40);
    expect(cut.trimmed).toBe(20);
    expect(() => planRun({ ...p, credit_cap: 0 }, now, null)).toThrow(/credit_cap/);
    expect(() => planRun({ ...p, per_slice: 200 }, now, null)).not.toThrow();
    expect(() => planRun({ ...p, created_from: now - 150 * H, max_age_h: 150, per_slice: 200 }, now, null)).toThrow(
      /workflow steps/,
    );
    expect(plannedSteps(p, 60, 0)).toBe(60 * 2 + 2 * Math.ceil((60 * 2 * 15) / 10) + 8);
    expect(BackfillParams.safeParse({ day_cap_frac: 0.85, credit_cap: 1 }).success).toBe(false);
    expect(planRun(params({ mode: "label_only", credit_cap: 5 }), now, null).slices).toEqual([]);
    const e = estimateCredits(p, { slices: 60, probes: 0 });
    expect(e).toMatchObject({ hours: 60, pools: 60 * 2 * 15 });
  });

  it("rounds created_from up to the hour: no slice starts before the window", () => {
    const p = params({ created_from: now - 90 * H + 1, created_to: now - 30 * H, credit_cap: 1 });
    const plan = planRun(p, now, null);
    expect(plan.slices[0]).toBe(now - 89 * H);
    expect(plan.slices).toHaveLength(59);
  });

  it("pilot preset: oldest 16 hours, 15 per slice, cap 1,500, baseline probe hours", () => {
    const p = pilotPreset(now, null);
    expect(p).toMatchObject({ per_slice: 15, credit_cap: 1500, loss_probe_baseline: true, mode: "full" });
    expect(p.created_from).toBe(now - 96 * H);
    expect((p.created_to ?? 0) - (p.created_from ?? 0)).toBe(16 * H);
    const plan = planRun(p, now, null);
    expect(plan.slices).toHaveLength(16);
    expect(plan.probes).toEqual(baselineHours().map((t) => ({ t, mode: "baseline" })));
    // A forward cutoff inside the window shortens it.
    expect(planRun(pilotPreset(now, now - 90 * H), now, now - 90 * H).slices).toHaveLength(6);
  });
});

describe("BackfillWorkflow orchestration (steps mocked: no CoinGecko call)", () => {
  const T = 1_796_256_000;
  const runParams = { created_from: T, created_to: T + H, dexes: ["pumpswap"], credit_cap: 100 };
  async function createRunRow(runId: string) {
    await env.DB.prepare(
      `INSERT INTO backfill_runs (run_id, created_at, updated_at, status, mode, params_json, credit_cap, credits_used)
       VALUES (?, 0, 0, 'running', 'full', ?, 100, 0)`,
    )
      .bind(runId, JSON.stringify(BackfillParams.parse(runParams)))
      .run();
  }
  const payload = (runId: string) => ({ run_id: runId, slices: [T], probes: [] });

  it("stops the run at the first budget refusal", async () => {
    await createRunRow("bf-wf-stop");
    await using instance = await introspectWorkflowInstance(env.BACKFILL, "bf-wf-stop");
    await instance.modify(async (m) => {
      await m.mockStepResult({ name: `slice:${T}:pumpswap` }, { kind: "stop", reason: "budget:run_cap" });
    });
    await env.BACKFILL.create({ id: "bf-wf-stop", params: payload("bf-wf-stop") });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ stopped: "budget:run_cap" });
    const run = await env.DB.prepare("SELECT status, reason FROM backfill_runs WHERE run_id = 'bf-wf-stop'").first();
    expect(run).toEqual({ status: "stopped", reason: "budget:run_cap" });
  });

  it("pages pools in batches from D1 and finishes with a summary", async () => {
    await createRunRow("bf-wf-done");
    await using instance = await introspectWorkflowInstance(env.BACKFILL, "bf-wf-done");
    await instance.modify(async (m) => {
      await m.mockStepResult({ name: `slice:${T}:pumpswap` }, { kind: "skipped_done" });
      await m.mockStepResult({ name: "page:0" }, ["a", "b"]);
      await m.mockStepResult({ name: "pools:0" }, { kind: "ok", n: 2 });
      await m.mockStepResult({ name: "page:1" }, []);
    });
    await env.BACKFILL.create({ id: "bf-wf-done", params: payload("bf-wf-done") });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ done: 2 });
    const run = await env.DB.prepare(
      "SELECT status, summary_json FROM backfill_runs WHERE run_id = 'bf-wf-done'",
    ).first<{ status: string; summary_json: string }>();
    expect(run?.status).toBe("done");
    expect(JSON.parse(run?.summary_json ?? "null")).toHaveProperty("labels");
  });

  it("marks the run failed on an uncaught error instead of leaving it running", async () => {
    await createRunRow("bf-wf-fail");
    await using instance = await introspectWorkflowInstance(env.BACKFILL, "bf-wf-fail");
    await instance.modify(async (m) => {
      await m.mockStepResult({ name: "init" }, { params: "{not json", proxy: null, status: "running", mode: "full" });
    });
    await env.BACKFILL.create({ id: "bf-wf-fail", params: payload("bf-wf-fail") });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toHaveProperty("failed");
    const run = await env.DB.prepare("SELECT status FROM backfill_runs WHERE run_id = 'bf-wf-fail'").first();
    expect(run).toEqual({ status: "failed" });
  });
});
