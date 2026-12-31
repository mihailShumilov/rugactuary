/** Automatic replay, stored counts, the edge cache's stale copies, and cohort rows beyond one page. */
import { WEB_AGGREGATE_NAMES, WEB_AGGREGATE_SQL } from "@rug-actuary/db/aggregates";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "./app";
import { AGGREGATES_MAX_AGE_S, d1Source } from "./data/d1-source";
import { loadFixtureTables } from "./data/fixture-source";
import { d1TokenSource, RESOLVED_PAGE } from "./data/token-source";
import { clearModeMemo, effectiveMode, MODE_TTL_MS } from "./mode";
import { memoryR2, seed, sqliteD1 } from "./test/sqlite-d1";

const nowS = () => Math.floor(Date.now() / 1000);
const brokenDb = {
  prepare: () => {
    throw new Error("D1_ERROR: D1 DB is overloaded");
  },
} as unknown as D1Database;

/** A Cache keyed by URL; it ignores max-age, so tests expire entries themselves. */
function fakeCache() {
  const m = new Map<string, Response>();
  return {
    m,
    match: async (r: Request) => m.get(r.url)?.clone(),
    put: async (r: Request, res: Response) => {
      m.set(r.url, new Response(await res.arrayBuffer(), res));
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("effective mode", () => {
  beforeEach(clearModeMemo);

  it("is replay while an outage is open, then live again, without a deploy", async () => {
    const { db, raw } = sqliteD1();
    const live = { MODE: "live", DB: db };
    expect(await effectiveMode(live, 0)).toBe("live");
    raw.exec("INSERT INTO cg_key_outages (started_at, last_checked_at, reason) VALUES (1, 1, 'http_401')");
    expect(await effectiveMode(live, MODE_TTL_MS - 1)).toBe("live"); // memo
    expect(await effectiveMode(live, MODE_TTL_MS)).toBe("replay");
    raw.exec("UPDATE cg_key_outages SET ended_at = 2");
    expect(await effectiveMode(live, 2 * MODE_TTL_MS)).toBe("live");
  });

  it("keeps the last known mode when D1 fails, and never changes a configured mode", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { db, raw } = sqliteD1();
    raw.exec("INSERT INTO cg_key_outages (started_at, last_checked_at, reason) VALUES (1, 1, 'http_401')");
    expect(await effectiveMode({ MODE: "live", DB: db }, 0)).toBe("replay");
    expect(await effectiveMode({ MODE: "live", DB: brokenDb }, MODE_TTL_MS)).toBe("replay");
    expect(await effectiveMode({ MODE: "fixtures", DB: brokenDb }, 0)).toBe("fixtures");
    expect(await effectiveMode({ MODE: "replay", DB: brokenDb }, 0)).toBe("replay");
  });
});

describe("stored counts", () => {
  it("equal the live counts, are used while recent, and are recounted when old", async () => {
    const { db, raw } = sqliteD1();
    await seed(raw, await loadFixtureTables());
    const read = async () => {
      const s = d1Source(db, memoryR2({}));
      return [
        await s.predictionCounts(),
        await s.outcomeCounts(),
        await s.resolvedPools(),
        await s.decisionPointSkips(),
        await s.decisionPointStatus(),
      ];
    };
    const live = await read();
    expect(live[0]?.length).toBeGreaterThan(0);
    const json = JSON.stringify(
      Object.fromEntries(WEB_AGGREGATE_NAMES.map((n) => [n, raw.prepare(WEB_AGGREGATE_SQL[n]).all()])),
    );
    raw.prepare("INSERT INTO web_aggregates (id, computed_at, json) VALUES (1, ?, ?)").run(nowS(), json);
    // Proof that the stored row is what gets served: the tables are empty now.
    raw.exec("PRAGMA foreign_keys = OFF; DELETE FROM outcomes; DELETE FROM predictions; DELETE FROM decision_points;");
    expect(await read()).toEqual(live);
    raw.prepare("UPDATE web_aggregates SET computed_at = ?").run(nowS() - AGGREGATES_MAX_AGE_S - 1);
    expect(await read()).toEqual([[], [], [], [], []]);
  });
});

describe("edge cache", () => {
  it("answers with the last good copy when D1 fails, and only then", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const cache = fakeCache();
    vi.stubGlobal("caches", { default: cache });
    const { db, raw } = sqliteD1();
    await seed(raw, await loadFixtureTables());
    const PUBLIC = memoryR2({});
    const live = { MODE: "live", DB: db, PUBLIC };
    const broken = { MODE: "live", DB: brokenDb, PUBLIC };

    expect((await app.request("/api/status", {}, broken)).status).toBe(500);
    const good = await app.request("/api/status", {}, live);
    expect(good.status).toBe(200);
    const body = await good.json();
    // Fresh copy: no D1 needed.
    const hit = await app.request("/api/status", {}, broken);
    expect(hit.status).toBe(200);
    expect(hit.headers.get("x-rug-actuary-stale")).toBeNull();
    // Fresh copy expired.
    for (const k of [...cache.m.keys()]) if (!k.includes("/stale/")) cache.m.delete(k);
    const stale = await app.request("/api/status", {}, broken);
    expect(stale.status).toBe(200);
    expect(stale.headers.get("x-rug-actuary-stale")).toBe("1");
    expect(stale.headers.get("cache-control")).toBe("no-store");
    expect(await stale.json()).toEqual(body);
    // A copy made in live never answers for replay.
    expect((await app.request("/api/status", {}, { MODE: "replay", DB: brokenDb, PUBLIC })).status).toBe(500);
    // Unknown query strings cannot create cache entries.
    expect((await app.request("/api/status?x=1", {}, live)).status).toBe(400);
  });
});

describe("cohort rows", () => {
  it("reads every resolved head, also beyond one page", async () => {
    const { db, raw } = sqliteD1();
    const n = RESOLVED_PAGE + 7;
    raw.exec(`PRAGMA foreign_keys = OFF;
      INSERT INTO batches (batch_id, kind, created_at, n, memo, status, block_time)
        VALUES ('b', 'commit', 1, 1, 'm', 'confirmed', 1000);
      INSERT INTO pools (pool_address, dex_id, base_mint, quote_mint, quote_kind, created_at, first_seen_at, source)
        VALUES ('p', 'pumpswap', 'm', 'q', 'SOL', 1, 1, 'forward');`);
    const pred = raw.prepare(
      `INSERT INTO predictions (id, batch_id, pool_address, t0, offset_h, h, model_hash, p_death, record_jcs, status,
         feature_version, label_version, el_frac, lgd, price_t0, reserve_t0, leaf_hash)
       VALUES (?, 'b', 'p', ?, 1, 24, 'x', 0.5, '{}', 'committed', 'F1', 'L1', 0, 0, 1, 30000, '00')`,
    );
    const out = raw.prepare(
      `INSERT INTO outcomes (prediction_id, label_version, h, status, died, resolved_at, resolve_batch_id, record_jcs)
       VALUES (?, 'L1', 24, 'alive', 0, 1, 'r', '{}')`,
    );
    raw.exec("BEGIN");
    for (let i = 0; i < n; i++) {
      pred.run(`id-${i}`, i);
      out.run(`id-${i}`);
    }
    raw.exec("COMMIT");
    expect((await d1TokenSource(db, memoryR2({})).resolved()).length).toBe(n);
  });
});
