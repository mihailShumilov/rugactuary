import { env } from "cloudflare:workers";
import type { AcquireResult, Gate } from "@rug-actuary/coingecko";
import { computeModelHash, PredictionRecord } from "@rug-actuary/core";
import { describe, expect, it } from "vitest";
import { makeClient } from "../src/collector/cg";
import {
  type CollectDeps,
  type CollectSummary,
  collectTick,
  discover,
  processDuePoints,
} from "../src/collector/collect";
import { backfillTokenLabels } from "../src/collector/labels-backfill";
import { D1CommitterStore } from "../src/committer/d1-store";
import type { LogFields } from "../src/committer/ports";
import { type JobDeps, type PoolJob, processPoolJob } from "../src/consumer/pool-job";
import { clearModelCache, modelKey } from "../src/predictor/model-store";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const addr = (tag: string, i: number) => `${tag}${B58[i % 58]}${"1".repeat(43 - tag.length)}`;
const SOL = "So11111111111111111111111111111111111111112";
const STOCK = "XsStock1111111111111111111111111111111111111";
const realNow = () => Math.floor(Date.now() / 1000);
const iso = (t: number) => new Date(t * 1000).toISOString().replace(".000Z", "Z");

const okGate: Gate = { acquire: async () => ({ ok: true }) as AcquireResult, record: async () => {} };
const logs: Array<{ event: string; fields: LogFields }> = [];
const log = (_l: string, event: string, fields: LogFields = {}) => {
  logs.push({ event, fields });
};

type Route = (url: URL) => unknown;
function fakeFetch(route: Route, calls: string[]) {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    calls.push(url.pathname + url.search);
    const body = route(url);
    if (body === 404) return new Response("not found", { status: 404 });
    if (body === 400) return new Response("bad request", { status: 400 });
    if (body === 401) return new Response("unauthorized", { status: 401 });
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
}

function megaItem(address: string, created: number, quote = SOL, dex = "pumpswap", base = addr("B", 0)) {
  return {
    id: `solana_${address}`,
    type: "pool",
    attributes: { address, pool_created_at: iso(created), reserve_in_usd: "1000.5" },
    relationships: {
      base_token: { data: { id: `solana_${base}`, type: "token" } },
      quote_token: { data: { id: `solana_${quote}`, type: "token" } },
      dex: { data: { id: dex, type: "dex" } },
    },
  };
}

function multiItem(address: string, reserve: string | null, tx6: number) {
  return {
    id: `solana_${address}`,
    type: "pool",
    attributes: {
      address,
      base_token_price_usd: "0.0000123",
      reserve_in_usd: reserve,
      locked_liquidity_percentage: "100.0",
      volume_usd: { h1: "10.5", h6: "100.25", h24: "200" },
      transactions: {
        h1: { buys: 1, sells: 1, buyers: 1, sellers: 1 },
        h6: { buys: Math.ceil(tx6 / 2), sells: Math.floor(tx6 / 2), buyers: 1, sellers: 1 },
      },
    },
    relationships: {},
  };
}

const MODEL_HASH_FIXTURE = "a".repeat(64);
function collectDepsFor(route: Route, calls: string[], sent: unknown[], predict = true): CollectDeps {
  return {
    db: env.DB,
    queue: {
      sendBatch: async (msgs: Iterable<MessageSendRequest>) => {
        for (const m of msgs) sent.push(m.body);
      },
    } as unknown as Queue,
    cg: makeClient({ apiKey: "test-key", gate: okGate, fetchImpl: fakeFetch(route, calls) }),
    now: realNow,
    log,
    modelHash: predict ? MODEL_HASH_FIXTURE : null,
  };
}

const emptySummary = (): CollectSummary => ({
  discovered: 0,
  due: 0,
  late: 0,
  snapshotted: 0,
  notFound: 0,
  prefiltered: 0,
  enqueued: 0,
  observed: 0,
  rechecked: 0,
  swept: 0,
});

async function insertPool(pool: string, created: number, quoteKind = "SOL", base = addr("B", 0), dex = "pumpswap") {
  await env.DB.prepare(
    `INSERT INTO pools (pool_address, dex_id, base_mint, quote_mint, quote_kind, created_at, first_seen_at, source)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'forward')`,
  )
    .bind(pool, dex, base, SOL, quoteKind, created, created)
    .run();
}
async function insertPoint(pool: string, off: number, due: number) {
  await env.DB.prepare(
    "INSERT INTO decision_points (pool_address, offset_h, due_at, status) VALUES (?, ?, ?, 'pending')",
  )
    .bind(pool, off, due)
    .run();
}
const point = (pool: string, off: number) =>
  env.DB.prepare("SELECT * FROM decision_points WHERE pool_address = ? AND offset_h = ?").bind(pool, off).first<{
    status: string;
    reason: string | null;
    t0: number | null;
    snapshot_id: number | null;
    model_hash: string | null;
    job_errors: number;
  }>();

describe("discovery", () => {
  it("inserts pools and four decision points once, marks rwa_stock quotes, stops at a known pool", async () => {
    const now = realNow();
    const main = Array.from({ length: 20 }, (_, i) => megaItem(addr("D", i), now - 600 - i * 10));
    const rwaPool = addr("R", 1);
    const rwa = [megaItem(rwaPool, now - 300, STOCK, "meteora-damm-v2")];
    const route: Route = (u) => {
      if (!u.pathname.endsWith("/megafilter")) return { data: [] };
      expect(u.searchParams.get("dexes")).toBe("pumpswap,meteora-damm-v2");
      expect(u.searchParams.get("sort")).toBe("pool_created_at_desc");
      expect(u.searchParams.get("pool_created_hour_max")).toBe("2");
      if (u.searchParams.get("quote_token_preset") === "rwa_stock") return { data: rwa };
      if (u.searchParams.get("page") !== "1") return { data: [] };
      const included = [
        {
          id: `solana_${addr("B", 0)}`,
          type: "token",
          attributes: { address: addr("B", 0), name: "Meow\u202e Coin", symbol: "MEOW" },
        },
      ];
      return { data: main, included };
    };
    const calls: string[] = [];
    const d = collectDepsFor(route, calls, []);
    expect(await discover(d)).toBe(21);
    const labelled = await env.DB.prepare("SELECT base_name, base_symbol FROM pools WHERE pool_address = ?")
      .bind(addr("D", 0))
      .first<{ base_name: string | null; base_symbol: string | null }>();
    expect(labelled).toEqual({ base_name: "Meow Coin", base_symbol: "MEOW" });
    expect(calls.filter((c) => c.includes("megafilter"))).toHaveLength(3); // rwa p1, main p1, main p2 (empty)

    const kinds = await env.DB.prepare(
      "SELECT pool_address, quote_kind, dex_id FROM pools WHERE pool_address IN (?, ?)",
    )
      .bind(rwaPool, addr("D", 0))
      .all<{ pool_address: string; quote_kind: string; dex_id: string }>();
    expect(Object.fromEntries(kinds.results.map((r) => [r.pool_address, r.quote_kind]))).toEqual({
      [rwaPool]: "RWA_STOCK",
      [addr("D", 0)]: "SOL",
    });
    const pts = await env.DB.prepare(
      "SELECT offset_h, due_at FROM decision_points WHERE pool_address = ? ORDER BY offset_h",
    )
      .bind(addr("D", 0))
      .all<{ offset_h: number; due_at: number }>();
    expect(pts.results).toEqual([1, 6, 24, 72].map((h) => ({ offset_h: h, due_at: now - 600 + h * 3600 })));

    calls.length = 0;
    expect(await discover(d)).toBe(0); // dedupe
    expect(calls.filter((c) => c.includes("megafilter"))).toHaveLength(2); // both passes stop at a known pool
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM decision_points WHERE pool_address = ?")
      .bind(addr("D", 0))
      .first<{ n: number }>();
    expect(n?.n).toBe(4);
  });
});

describe("token labels backfill", () => {
  it("fills NULL labels from stored megafilter responses across pages, never overwriting", async () => {
    const now = realNow();
    await insertPool(addr("Lbl", 1), now, "SOL", addr("Mbl", 1));
    await insertPool(addr("Lbl", 2), now, "SOL", addr("Mbl", 2));
    await env.DB.prepare("UPDATE pools SET base_symbol = 'KEEP' WHERE pool_address = ?").bind(addr("Lbl", 2)).run();
    const tok = (m: string, name: string, symbol: string) => ({
      type: "token",
      attributes: { address: m, name, symbol },
    });
    await env.RAW.put(
      "raw/megafilterPools/2026/12/01/a-1.json",
      JSON.stringify({ data: [], included: [tok(addr("Mbl", 1), "One", "ONE")] }),
    );
    await env.RAW.put(
      "raw/megafilterPools/2026/12/01/b-2.json",
      JSON.stringify({ data: [], included: [tok(addr("Mbl", 2), "Two", "TWO")] }),
    );
    await env.RAW.put("raw/megafilterPools/2026/12/01/c-3.json", "{truncated");
    let cursor: string | undefined;
    let pages = 0;
    do {
      const r = await backfillTokenLabels(env.DB, env.RAW, { limit: 1, ...(cursor ? { cursor } : {}) });
      cursor = r.cursor ?? undefined;
      pages++;
    } while (cursor && pages < 10);
    const rows = await env.DB.prepare(
      "SELECT pool_address, base_name, base_symbol FROM pools WHERE pool_address IN (?, ?)",
    )
      .bind(addr("Lbl", 1), addr("Lbl", 2))
      .all<{ pool_address: string; base_name: string | null; base_symbol: string | null }>();
    const by = Object.fromEntries(rows.results.map((r) => [r.pool_address, [r.base_name, r.base_symbol]]));
    expect(by[addr("Lbl", 1)]).toEqual(["One", "ONE"]);
    expect(by[addr("Lbl", 2)]).toEqual(["Two", "KEEP"]);
    await env.DB.prepare("DELETE FROM pools WHERE pool_address IN (?, ?)").bind(addr("Lbl", 1), addr("Lbl", 2)).run();
  });
});

describe("due decision points", () => {
  it("skips late points without any API call", async () => {
    const now = realNow();
    const p = addr("L", 1);
    await insertPool(p, now - 3600 - 1900);
    await insertPoint(p, 1, now - 1900);
    const calls: string[] = [];
    const s = emptySummary();
    await processDuePoints(
      collectDepsFor(() => ({ data: [] }), calls, []),
      s,
    );
    expect(calls).toHaveLength(0);
    expect(await point(p, 1)).toMatchObject({ status: "skipped", reason: "late", t0: null });
    expect(s.late).toBe(1);
  });

  it("snapshots due points; skips only exact scope items before any trades call (no activity pre-screen)", async () => {
    const now = realNow();
    const created = now - 3600 - 120;
    const [low, quiet, good, gone, other, major, broken] = [
      addr("F", 1),
      addr("F", 2),
      addr("F", 3),
      addr("F", 4),
      addr("F", 5),
      addr("F", 6),
      addr("F", 7),
    ];
    for (const p of [low, quiet, good, gone, broken]) await insertPool(p, created);
    await insertPool(other, created, "OTHER");
    await insertPool(major, created, "SOL", SOL);
    for (const p of [low, quiet, good, gone, other, major, broken]) await insertPoint(p, 1, created + 3600);
    const brokenItem = multiItem(broken, "30000", 50) as { attributes: Record<string, unknown> };
    brokenItem.attributes.transactions = "not an object"; // fails the item schema but the pool IS present
    const route: Route = (u) => {
      expect(u.pathname).toContain("/pools/multi/");
      return {
        data: [
          multiItem(low, "24999.99", 100),
          multiItem(quiet, "30000", 9),
          multiItem(good, "30000", 10),
          multiItem(other, "90000", 100),
          multiItem(major, "90000", 100),
          brokenItem,
        ],
      };
    };
    const calls: string[] = [];
    const sent: unknown[] = [];
    const s = emptySummary();
    await processDuePoints(collectDepsFor(route, calls, sent), s);
    expect(calls).toHaveLength(1); // one pools/multi call for all seven
    expect((await point(low, 1))?.reason).toBe("scope:reserve");
    expect(await point(quiet, 1)).toMatchObject({ status: "queued", model_hash: MODEL_HASH_FIXTURE }); // h6 = 9: still a job
    expect((await point(broken, 1))?.reason).toBe("snapshot_invalid"); // never "not_found"
    expect((await point(gone, 1))?.reason).toBe("not_found");
    expect((await point(other, 1))?.reason).toBe("scope:quote");
    expect((await point(major, 1))?.reason).toBe("scope:major");
    const q = await point(good, 1);
    expect(q).toMatchObject({ status: "queued", reason: null });
    expect(sent).toContainEqual({ pool: good, offset_h: 1, t0: q?.t0, snapshot_id: q?.snapshot_id, mode: "forward" });
    expect(sent).toHaveLength(2);
    const snap = await env.DB.prepare("SELECT * FROM snapshots WHERE id = ?")
      .bind(q?.snapshot_id ?? -1)
      .first<{ ts: number; reserve_usd: number; offset_h: number; tx_h6: number; price_usd: number }>();
    expect(snap).toMatchObject({ ts: q?.t0, reserve_usd: 30000, offset_h: 1, tx_h6: 10, price_usd: 0.0000123 });
    // the snapshot is taken for out-of-scope points too (protocol §4)
    const lowSnap = await point(low, 1);
    expect(lowSnap?.snapshot_id).not.toBeNull();
    expect((await point(low, 1))?.model_hash).toBe(MODEL_HASH_FIXTURE);
    expect(s).toMatchObject({ snapshotted: 5, notFound: 1, enqueued: 2, prefiltered: 4 });
  });

  it("without MODEL_HASH snapshots but enqueues nothing", async () => {
    const now = realNow();
    const p = addr("N", 1);
    await insertPool(p, now - 3700);
    await insertPoint(p, 1, now - 100);
    const sent: unknown[] = [];
    await processDuePoints(
      collectDepsFor(() => ({ data: [multiItem(p, "50000", 100)] }), [], sent, false),
      emptySummary(),
    );
    expect(sent).toHaveLength(0);
    expect(await point(p, 1)).toMatchObject({ status: "skipped", reason: "no_model" });
  });
});

// ---------------- consumer ----------------

const BASE = "TokenMint1111111111111111111111111111111pump";
const DEV = "DevWa11et1111111111111111111111111111111111";

async function putModel(opts: { committed?: boolean; id?: string } = { committed: true }): Promise<string> {
  const body = {
    format: "rug-actuary-model/v1",
    model_id: opts.id ?? "M0-test",
    kind: "rates",
    feature_version: "F1",
    label_version: "L1",
    features: [],
    rates: {
      "24": { p: 0.3, n: 100 },
      "72": { p: 0.45, n: 100 },
      "168": { p: 0.45, n: 100 },
      "24|pumpswap|1": { p: 0.25, n: 40 },
    },
    lgd: { by_cohort: { "pumpswap|SOL": 0.9 }, default: 0.85 },
    survivor_loss: { by_cohort: {}, default: 0.1 },
  };
  const hash = await computeModelHash(body);
  await env.PUBLIC.put(modelKey(hash), JSON.stringify({ ...body, model_hash: hash }));
  if (opts.committed) await commitModelMemo(hash);
  return hash;
}

/** A confirmed `RA1|protocol` batch naming `hash` (the predictor builds records only after it). */
async function commitModelMemo(hash: string): Promise<void> {
  await env.DB.prepare(
    `INSERT OR IGNORE INTO batches (batch_id, kind, created_at, n, merkle_root, model_hash, memo, status, tx_sig, slot,
       block_time) VALUES (?, 'protocol', 1, 0, NULL, ?, 'RA1|protocol|x', 'confirmed', 'sig', 1, 2)`,
  )
    .bind(`protocol-${hash.slice(0, 12)}`, hash)
    .run();
}

function tradeItem(i: number, ts: number, kind: "buy" | "sell", price: string, anomalous = false, who = `W${i}`) {
  const buy = kind === "buy";
  return {
    id: `solana_${ts}_tx${i}_0_${ts}`,
    type: "trade",
    attributes: {
      block_number: ts,
      block_timestamp: iso(ts),
      tx_hash: `tx${i}`,
      tx_from_address: who,
      kind,
      from_token_address: buy ? SOL : BASE,
      to_token_address: buy ? BASE : SOL,
      from_token_amount: "1",
      to_token_amount: "1",
      price_from_in_usd: buy ? "100" : price,
      price_to_in_usd: buy ? price : "100",
      price_from_in_currency_token: "1",
      price_to_in_currency_token: "1",
      volume_in_usd: "50.5",
      is_anomalous: anomalous,
    },
  };
}

async function seedQueued(pool: string, t0: number, created: number, reserve = 40_000): Promise<PoolJob> {
  await env.DB.prepare(
    `INSERT INTO pools (pool_address, dex_id, base_mint, quote_mint, quote_kind, created_at, first_seen_at, source)
     VALUES (?, 'pumpswap', ?, ?, 'SOL', ?, ?, 'forward')`,
  )
    .bind(pool, BASE, SOL, created, created)
    .run();
  const snap = await env.DB.prepare(
    "INSERT INTO snapshots (pool_address, ts, reserve_usd, offset_h, raw_keys) VALUES (?, ?, ?, 1, '[]') RETURNING id",
  )
    .bind(pool, t0, reserve)
    .first<{ id: number }>();
  const id = snap?.id ?? 0;
  await env.DB.prepare(
    "INSERT INTO decision_points (pool_address, offset_h, due_at, status, t0, snapshot_id) VALUES (?, 1, ?, 'queued', ?, ?)",
  )
    .bind(pool, created + 3600, t0, id)
    .run();
  return { pool, offset_h: 1, t0, snapshot_id: id, mode: "forward" };
}

type JobRouteOpts = {
  start?: number;
  spacing?: number;
  failTrades?: (from: number) => boolean;
  /** tokenInfo attributes in place of the default pump.fun ones. */
  info?: Record<string, unknown>;
};
function jobRoute(t0: number, nTrades: number, o: JobRouteOpts = {}): Route {
  const start = o.start ?? t0 - 3000;
  const spacing = o.spacing ?? 60;
  const all = Array.from({ length: nTrades }, (_, i) =>
    tradeItem(i, start + i * spacing, i % 3 === 0 ? "sell" : "buy", (0.0001 * (1 + i / 100)).toString(), i === 0),
  );
  all.push(tradeItem(999, t0 + 60, "buy", "1")); // after t0: must never be used
  return (u) => {
    if (u.pathname.endsWith("/info"))
      return {
        data: {
          id: `solana_${BASE}`,
          type: "token",
          attributes: o.info ?? {
            gt_score: 41.25,
            developer_address: DEV,
            categories: ["Pump Fun"],
            gt_category_ids: ["pump-fun", 7, null], // non-strings are dropped, never a failure
            launchpad_details: { graduation_percentage: 100, completed: true },
          },
        },
      };
    if (u.pathname.endsWith("/trades/range")) {
      const from = Number(u.searchParams.get("from"));
      const to = Number(u.searchParams.get("to"));
      expect(to).toBeLessThanOrEqual(t0); // never beyond t0
      expect(u.searchParams.get("include_anomalous")).toBe("true");
      if (o.failTrades?.(from)) return 400;
      // This fake is loose at the upper edge (one minute past `to`); the client must filter.
      const page = all.filter((t) => {
        const ts = Date.parse(t.attributes.block_timestamp) / 1000;
        return ts >= from && ts <= to + 60;
      });
      return { data: page.reverse(), meta: { next_cursor: null } };
    }
    if (u.pathname.endsWith("/liquidity_events"))
      return {
        data: [
          {
            id: "le1",
            type: "liquidity_event",
            attributes: { block_timestamp: iso(t0 - 7000), kind: "remove", volume_in_usd: "4000" },
          },
          {
            id: "le2",
            type: "liquidity_event",
            attributes: { block_timestamp: iso(t0 - 6000), kind: "migrate", volume_in_usd: "1" },
          },
        ],
        meta: { next_cursor: null },
      };
    throw new Error(`unexpected ${u.pathname}`);
  };
}

function jobDepsFor(
  route: Route,
  calls: string[],
  now: number,
  modelHash: string | null,
  gate: Gate = okGate,
): JobDeps {
  return {
    db: env.DB,
    raw: env.RAW,
    models: env.PUBLIC,
    cg: makeClient({ apiKey: "k", gate, fetchImpl: fakeFetch(route, calls), maxGateWaitMs: 0 }),
    now: () => now,
    log,
    modelHash,
  };
}

describe("pool job consumer", () => {
  it("accepts a tokenInfo with no launchpad_details key (tokens outside a launchpad)", async () => {
    clearModelCache();
    const hash = await putModel();
    const t0 = realNow() - 30;
    const pool = addr("J", 9);
    const job = await seedQueued(pool, t0, t0 - 3600 - 120);
    // Shape of a live response (4 Dec 2026): the key is absent, not null.
    const info = { gt_score: 67.01, developer_address: DEV, categories: [], gt_category_ids: [] };
    const out = await processPoolJob(jobDepsFor(jobRoute(t0, 30, { info }), [], t0 + 60, hash), job);
    expect(logs.filter((l) => l.event === "pool_job.error" && l.fields.pool === pool)).toEqual([]);
    expect(out).toEqual({ kind: "ack", status: "done" });
    const feat = await env.DB.prepare("SELECT json FROM features WHERE pool_address = ? AND t0 = ?")
      .bind(pool, t0)
      .first<{ json: string }>();
    const f = JSON.parse(feat?.json ?? "{}");
    expect(f.gt_category_pumpfun).toBe(0);
    expect(f.launchpad_details_present).toBe(0);
  });

  it("writes three pending predictions the committer accepts, then is a no-op on redelivery", async () => {
    clearModelCache();
    const hash = await putModel();
    const t0 = realNow() - 30;
    const pool = addr("J", 1);
    const job = await seedQueued(pool, t0, t0 - 3600 - 120);
    const calls: string[] = [];
    const out = await processPoolJob(jobDepsFor(jobRoute(t0, 30), calls, t0 + 60, hash), job);
    expect(logs.filter((l) => l.event === "pool_job.error")).toEqual([]);
    expect(out).toEqual({ kind: "ack", status: "done" });

    const preds = await env.DB.prepare(
      "SELECT id, batch_id, status, offset_h, h, p_death, record_jcs FROM predictions WHERE pool_address = ? ORDER BY h",
    )
      .bind(pool)
      .all<{ id: string; batch_id: string; status: string; h: number; p_death: number; record_jcs: string }>();
    expect(preds.results.map((r) => [r.h, r.status, r.p_death])).toEqual([
      [24, "pending", 0.25],
      [72, "pending", 0.45],
      [168, "pending", 0.45],
    ]);
    const batch = preds.results[0]?.batch_id ?? "";
    expect(batch).toMatch(new RegExp(`^c-\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\dZ-${hash.slice(0, 8)}$`));
    expect(preds.results[0]?.id).toBe(`${batch}:${pool}:24`);
    const rec = PredictionRecord.parse(JSON.parse(preds.results[0]?.record_jcs ?? "{}"));
    expect(rec).toMatchObject({
      model: hash,
      t0,
      offset_h: 1,
      p_a: 0.25,
      p_b: null,
      gt_score_t0: 41.25,
      reserve_t0: 40000,
    });
    expect(rec.price_t0).toBe(0.000129);
    expect((await point(pool, 1))?.status).toBe("done");
    const spent = await env.DB.prepare(
      "SELECT job_credits FROM decision_points WHERE pool_address = ? AND offset_h = 1",
    )
      .bind(pool)
      .first<{ job_credits: number }>();
    expect(calls.length).toBeGreaterThan(0);
    expect(spent?.job_credits).toBe(calls.length); // one credit per CoinGecko call made by the job

    // committer compatibility: exactly these rows are its pending set for the cycle
    const pending = await new D1CommitterStore(env.DB).pendingPredictions(batch);
    expect(pending.filter((r) => r.poolAddress === pool)).toHaveLength(3);

    const feat = await env.DB.prepare("SELECT json FROM features WHERE pool_address = ? AND t0 = ?")
      .bind(pool, t0)
      .first<{ json: string }>();
    const f = JSON.parse(feat?.json ?? "{}");
    expect(f.trades_last_6h).toBe(30); // the trade after t0 is ignored
    expect(f.gt_category_pumpfun).toBe(1);
    expect(f.launchpad_details_present).toBe(1);
    expect(f.lp_removed_usd_frac).toBe(0.1);
    expect(f.lp_events_n).toBe(2); // unknown kind "migrate" counted, not a failure
    const segs = await env.RAW.list({ prefix: `trades/${pool}/` });
    expect(segs.objects).toHaveLength(1);
    // key = <fetchedAt>-<from>-<to>: key order is fetch order (freshest copy wins on reload)
    expect(segs.objects[0]?.key).toMatch(
      new RegExp(`^trades/${pool}/${String(t0 + 60).padStart(10, "0")}-\\d{10}-\\d{10}\\.jsonl$`),
    );
    const lp = await env.DB.prepare(
      "SELECT last_trades_ts, gt_category_pumpfun, launchpad_details_present, developer_address FROM pools WHERE pool_address = ?",
    )
      .bind(pool)
      .first();
    expect(lp).toEqual({
      last_trades_ts: t0,
      gt_category_pumpfun: 1,
      launchpad_details_present: 1,
      developer_address: DEV,
    });
    expect((await point(pool, 1))?.model_hash).toBe(hash);

    calls.length = 0;
    expect(await processPoolJob(jobDepsFor(jobRoute(t0, 30), calls, t0 + 90, hash), job)).toEqual({
      kind: "ack",
      status: "noop",
    });
    expect(calls).toHaveLength(0);
  });

  it("skips out-of-scope points with the protocol reason and writes no prediction", async () => {
    const hash = await putModel();
    const t0 = realNow() - 30;
    const pool = addr("J", 2);
    const job = await seedQueued(pool, t0, t0 - 3600 - 120);
    const calls: string[] = [];
    const out = await processPoolJob(jobDepsFor(jobRoute(t0, 19), calls, t0 + 60, hash), job);
    expect(out).toEqual({ kind: "ack", status: "skipped", reason: "scope:activity" });
    // exact item 4 from trades/range, decided before tokenInfo / liquidity events are bought
    expect(calls.every((c) => c.includes("/trades/range"))).toBe(true);
    expect(await point(pool, 1)).toMatchObject({ status: "skipped", reason: "scope:activity" });
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM predictions WHERE pool_address = ?")
      .bind(pool)
      .first<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it("skips as commit_late when the job runs too late, before any API call", async () => {
    const hash = await putModel();
    const t0 = realNow() - 30;
    const pool = addr("J", 3);
    const job = await seedQueued(pool, t0, t0 - 3600 - 120);
    const calls: string[] = [];
    const out = await processPoolJob(jobDepsFor(jobRoute(t0, 30), calls, t0 + 3000, hash), job);
    expect(out).toMatchObject({ status: "skipped", reason: "commit_late" });
    expect(calls).toHaveLength(0);
  });

  it("retries on a gate wait instead of sleeping, and skips on budget refusal", async () => {
    const hash = await putModel();
    const t0 = realNow() - 30;
    const waitGate: Gate = { acquire: async () => ({ ok: false, retryAfterMs: 1500 }), record: async () => {} };
    const job = await seedQueued(addr("J", 4), t0, t0 - 3600 - 120);
    expect(await processPoolJob(jobDepsFor(jobRoute(t0, 30), [], t0 + 60, hash, waitGate), job)).toEqual({
      kind: "retry",
      delaySeconds: 30,
    });
    expect(await point(addr("J", 4), 1)).toMatchObject({ status: "queued", job_errors: 0 }); // not an error
    const capGate: Gate = { acquire: async () => ({ ok: false, budgetExceeded: "daily" }), record: async () => {} };
    expect(await processPoolJob(jobDepsFor(jobRoute(t0, 30), [], t0 + 60, hash, capGate), job)).toMatchObject({
      status: "skipped",
      reason: "budget",
    });
  });

  it("fetches trades in ascending chunks and resumes from the last stored chunk after an error", async () => {
    const hash = await putModel();
    const t0 = realNow() - 30;
    const created = t0 - 30 * 3600;
    const pool = addr("K", 1);
    const job = await seedQueued(pool, t0, created);
    const chunk2From = created - 60 + 24 * 3600;
    let failed = false;
    const opts = {
      start: created + 30,
      spacing: 15 * 60,
      failTrades: (from: number) => {
        if (from !== chunk2From || failed) return false;
        failed = true;
        return true;
      },
    };
    const calls: string[] = [];
    expect(await processPoolJob(jobDepsFor(jobRoute(t0, 120, opts), calls, t0 + 60, hash), job)).toEqual({
      kind: "retry",
      delaySeconds: 60,
    });
    expect(calls.filter((c) => c.includes("/trades/range"))).toHaveLength(2);
    const mid = await env.DB.prepare("SELECT last_trades_ts FROM pools WHERE pool_address = ?")
      .bind(pool)
      .first<{ last_trades_ts: number }>();
    expect(mid?.last_trades_ts).toBe(chunk2From); // first chunk persisted
    expect((await point(pool, 1))?.job_errors).toBe(1);

    calls.length = 0;
    expect(await processPoolJob(jobDepsFor(jobRoute(t0, 120, opts), calls, t0 + 120, hash), job)).toEqual({
      kind: "ack",
      status: "done",
    });
    const ranges = calls.filter((c) => c.includes("/trades/range"));
    expect(ranges).toHaveLength(1); // resumed at chunk2From − 600, not from creation
    expect(ranges[0]).toContain(`from=${chunk2From - 600}`);
    const f = JSON.parse(
      (await env.DB.prepare("SELECT json FROM features WHERE pool_address = ?").bind(pool).first<{ json: string }>())
        ?.json ?? "{}",
    );
    expect(f.vol_first_1h_log).toBeGreaterThan(0); // early trades came from the stored first chunk
    expect(f.trades_last_6h).toBe(24); // trades i = 96…119 fall in (t0 − 6 h, t0]
  });

  it("skips with job_error after three counted errors", async () => {
    const hash = await putModel();
    const t0 = realNow() - 30;
    const pool = addr("K", 2);
    const job = await seedQueued(pool, t0, t0 - 3720);
    const route = jobRoute(t0, 30, { failTrades: () => true });
    expect(await processPoolJob(jobDepsFor(route, [], t0 + 60, hash), job)).toMatchObject({ kind: "retry" });
    expect(await processPoolJob(jobDepsFor(route, [], t0 + 60, hash), job)).toMatchObject({ kind: "retry" });
    expect(await processPoolJob(jobDepsFor(route, [], t0 + 60, hash), job)).toMatchObject({
      status: "skipped",
      reason: "job_error",
    });
  });

  it("on the trades page cap stores the partial pages, marks the pool and skips its later points without calls", async () => {
    const hash = await putModel();
    const t0 = realNow() - 30;
    const pool = addr("K", 3);
    const job = await seedQueued(pool, t0, t0 - 3720);
    let n = 0;
    const endless: Route = (u) => {
      if (!u.pathname.endsWith("/trades/range")) throw new Error(`unexpected ${u.pathname}`);
      n++;
      return { data: [tradeItem(n, t0 - 60, "buy", "0.0001")], meta: { next_cursor: `c${n}` } };
    };
    const calls: string[] = [];
    expect(await processPoolJob(jobDepsFor(endless, calls, t0 + 60, hash), job)).toEqual({
      kind: "ack",
      status: "skipped",
      reason: "budget:trades_cap",
    });
    expect(calls).toHaveLength(100);
    const row = await env.DB.prepare("SELECT last_trades_ts, trades_capped_at FROM pools WHERE pool_address = ?")
      .bind(pool)
      .first<{ last_trades_ts: number; trades_capped_at: number | null }>();
    expect(row).toEqual({ last_trades_ts: t0, trades_capped_at: t0 + 60 });
    const seg = (await env.RAW.list({ prefix: `trades/${pool}/` })).objects;
    expect(seg).toHaveLength(1); // the partial pages are kept
    const lines = (await (await env.RAW.get(seg[0]?.key ?? ""))?.text())?.split("\n");
    expect(lines).toHaveLength(100);

    // A later point of the same pool: skipped with no CoinGecko call.
    await env.DB.prepare("UPDATE decision_points SET status = 'queued', reason = NULL WHERE pool_address = ?")
      .bind(pool)
      .run();
    calls.length = 0;
    expect(await processPoolJob(jobDepsFor(endless, calls, t0 + 90, hash), job)).toMatchObject({
      reason: "budget:trades_cap",
    });
    expect(calls).toHaveLength(0);
  });

  it("retries a 401 after 300 s without counting a job error", async () => {
    const hash = await putModel();
    const t0 = realNow() - 30;
    const pool = addr("K", 4);
    const job = await seedQueued(pool, t0, t0 - 3720);
    expect(
      await processPoolJob(
        jobDepsFor(() => 401, [], t0 + 60, hash),
        job,
      ),
    ).toEqual({
      kind: "retry",
      delaySeconds: 300,
    });
    expect((await point(pool, 1))?.job_errors).toBe(0);
  });

  it("records rate_wait_exhausted instead of retrying into the DLQ", async () => {
    const hash = await putModel();
    const t0 = realNow() - 30;
    const pool = addr("K", 5);
    const job = await seedQueued(pool, t0, t0 - 3720);
    const waitGate: Gate = { acquire: async () => ({ ok: false, retryAfterMs: 60_000 }), record: async () => {} };
    expect(await processPoolJob(jobDepsFor(jobRoute(t0, 30), [], t0 + 60, hash, waitGate), job, 15)).toEqual({
      kind: "ack",
      status: "skipped",
      reason: "rate_wait_exhausted",
    });
  });

  it("refuses to predict when the stored model does not match MODEL_HASH", async () => {
    clearModelCache();
    const t0 = realNow() - 30;
    const bad = "f".repeat(64);
    await env.PUBLIC.put(modelKey(bad), JSON.stringify({ kind: "rates" }));
    await commitModelMemo(bad);
    const job = await seedQueued(addr("J", 5), t0, t0 - 3600 - 120);
    expect(await processPoolJob(jobDepsFor(jobRoute(t0, 30), [], t0 + 60, bad), job)).toMatchObject({
      status: "skipped",
      reason: "model_invalid",
    });
  });

  it("builds no records under a hash before a confirmed protocol / model memo names it", async () => {
    clearModelCache();
    const hash = await putModel({ committed: false, id: "M0-uncommitted" });
    const t0 = realNow() - 30;
    const pool = addr("J", 6);
    const job = await seedQueued(pool, t0, t0 - 3600 - 120);
    const calls: string[] = [];
    expect(await processPoolJob(jobDepsFor(jobRoute(t0, 30), calls, t0 + 60, hash), job)).toEqual({
      kind: "ack",
      status: "skipped",
      reason: "model_not_committed",
    });
    expect(calls).toEqual([]); // no CoinGecko call
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM predictions WHERE pool_address = ?").bind(pool).first();
    expect(n).toEqual({ n: 0 });
    // A memo that is built or sent but not confirmed does not count either.
    await env.DB.prepare(
      `INSERT INTO batches (batch_id, kind, created_at, n, merkle_root, model_hash, memo, status)
       VALUES (?, 'model', 1, 0, NULL, ?, 'RA1|model|x', 'sent')`,
    )
      .bind(`model-${hash.slice(0, 12)}`, hash)
      .run();
    const job2 = await seedQueued(addr("J", 7), t0, t0 - 3600 - 120);
    expect(await processPoolJob(jobDepsFor(jobRoute(t0, 30), [], t0 + 60, hash), job2)).toMatchObject({
      reason: "model_not_committed",
    });
  });
});

// ---------------- reserve observations ----------------

describe("reserve observations at window end", () => {
  async function committed(pool: string, batchId: string, s: number, h: number) {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO batches (batch_id, kind, created_at, n, memo, status, block_time, tx_sig, slot)
       VALUES (?, 'commit', ?, 1, 'm', 'confirmed', ?, 'sig', 1)`,
    )
      .bind(batchId, s, s)
      .run();
    await env.DB.prepare(
      `INSERT INTO predictions (id, batch_id, pool_address, t0, offset_h, h, status, model_hash, feature_version,
         label_version, p_death, el_frac, lgd, price_t0, reserve_t0, record_jcs, leaf_hash)
       VALUES (?, ?, ?, ?, 1, ?, 'committed', 'm', 'F1', 'L1', 0.5, 0.5, 0.9, 1, 30000, '{}', 'x')`,
    )
      .bind(`${batchId}:${pool}:${h}`, batchId, pool, s - 900, h)
      .run();
  }
  const obs = (pool: string) =>
    env.DB.prepare(
      "SELECT kind, e, present, reserve_usd, observed_at FROM reserve_observations WHERE pool_address = ? ORDER BY kind",
    )
      .bind(pool)
      .all<{ kind: string; e: number; present: number; reserve_usd: number | null; observed_at: number }>();

  it("observes only inside [e, e + 2 h], once, and re-checks absent pools in [e + 24 h, e + 26 h]", async () => {
    const now = realNow();
    const inWin = addr("Q", 1);
    const absent = addr("Q", 2);
    const future = addr("Q", 3);
    const past = addr("Q", 4);
    const s = now - 86_400 - 100; // e = floor_hour(now − 100) ≤ now ≤ e + 2 h
    await committed(inWin, "c-obs-1", s, 24);
    await committed(absent, "c-obs-1", s, 24);
    await committed(future, "c-obs-2", now - 86_400 + 3700, 24); // e in the future
    await committed(past, "c-obs-3", now - 86_400 - 7300 - 3600, 24); // window closed
    const invalid = addr("Q", 6);
    await committed(invalid, "c-obs-1", s, 24);
    const bad = multiItem(invalid, "999", 1) as { attributes: Record<string, unknown> };
    bad.attributes.transactions = 7; // unparseable item: still present
    const route: Route = () => ({ data: [multiItem(inWin, "12345.5", 1), bad] });
    const calls: string[] = [];
    const d = collectDepsFor(route, calls, []);
    const summary = await collectTick({ ...d, cg: d.cg });
    expect(summary.observed).toBe(3);
    expect((await obs(invalid)).results).toEqual([
      expect.objectContaining({ kind: "end", present: 1, reserve_usd: null }),
    ]);
    const e = Math.floor((s + 86_400) / 3600) * 3600;
    expect((await obs(inWin)).results).toEqual([
      expect.objectContaining({ kind: "end", e, present: 1, reserve_usd: 12345.5 }),
    ]);
    expect((await obs(absent)).results).toEqual([
      expect.objectContaining({ kind: "end", e, present: 0, reserve_usd: null }),
    ]);
    expect((await obs(future)).results).toHaveLength(0);
    expect((await obs(past)).results).toHaveLength(0);

    // second tick: nothing new
    const again = await collectTick(d);
    expect(again.observed).toBe(0);

    // re-check: an absent `end` observation 24 h earlier
    const old = addr("Q", 5);
    const eOld = Math.floor((now - 86_400 - 100) / 3600) * 3600;
    await env.DB.prepare(
      "INSERT INTO reserve_observations (pool_address, e, kind, observed_at, present) VALUES (?, ?, 'end', ?, 0)",
    )
      .bind(old, eOld, eOld + 60)
      .run();
    const r = await collectTick(collectDepsFor(() => ({ data: [] }), [], []));
    expect(r.rechecked).toBe(1);
    expect((await obs(old)).results.map((x) => [x.kind, x.present])).toEqual([
      ["end", 0],
      ["recheck", 0],
    ]);
  });
});
