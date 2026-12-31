import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BatchList,
  MarketsResponse,
  ModelRunsResponse,
  ProofResponse,
  StatusResponse,
  TrackRecord,
} from "@rug-actuary/core";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../app";
import { memoryR2, publicFiles, seed, sqliteD1 } from "../test/sqlite-d1";
import { d1Source } from "./d1-source";
import { buildWebFixtures } from "./fixture-gen";
import { FixturePack } from "./fixture-pack";
import { type FixtureTables, fixtureSource, loadFixtureTables } from "./fixture-source";
import type { DataSource } from "./source";

let t: FixtureTables;
let d1: DataSource;
let fx: DataSource;
let liveEnv: Record<string, unknown>;

beforeAll(async () => {
  t = await loadFixtureTables();
  const { db, raw } = sqliteD1();
  await seed(raw, t);
  const bucket = memoryR2(publicFiles(t));
  d1 = d1Source(db, bucket);
  fx = fixtureSource(async () => t);
  liveEnv = { MODE: "live", DB: db, PUBLIC: bucket };
});

const canon = (rows: readonly unknown[]) => rows.map((r) => JSON.stringify(r)).sort();

describe("d1Source agrees with the fixture source on the same world", () => {
  it.each(["predictionCounts", "outcomeCounts", "resolvedPools", "decisionPointStatus", "batchTotals"] as const)(
    "%s",
    async (m) => {
      expect(canon(await d1[m]())).toEqual(canon(await fx[m]()));
    },
  );

  it("decisionPointSkips, latestSnapshot", async () => {
    expect(canon(await d1.decisionPointSkips())).toEqual(canon(await fx.decisionPointSkips()));
    expect(await d1.latestSnapshot()).toEqual(await fx.latestSnapshot());
    expect(await d1.latestSnapshot("nightly")).toEqual(await fx.latestSnapshot("nightly"));
    expect((await d1.latestSnapshot("nightly"))?.computed_at).toBeLessThan(
      (await d1.latestSnapshot())?.computed_at ?? 0,
    );
    expect(await d1.confirmatoryResult(1797292800)).toBeNull();
    expect(await d1.latestGateUsage()).toBeNull();
  });

  it("listBatches pages identically and hides failed batches", async () => {
    for (const kind of [null, "commit", "resolve"] as const) {
      const a = await d1.listBatches({ kind, limit: 500, after: null });
      expect(a).toEqual(await fx.listBatches({ kind, limit: 500, after: null }));
      expect(a.some((b) => b.batch_id === "c-failed")).toBe(false);
      const mid = a[3];
      if (mid) {
        const after = { created_at: mid.created_at, batch_id: mid.batch_id };
        expect(await d1.listBatches({ kind, limit: 5, after })).toEqual(
          await fx.listBatches({ kind, limit: 5, after }),
        );
      }
    }
    expect(await d1.getBatch("c-failed")).toBeNull();
  });

  it("predictionsForPool", async () => {
    const pool = t.predictions[5]?.record.pool as string;
    expect(await d1.predictionsForPool(pool)).toEqual(await fx.predictionsForPool(pool));
  });
});

describe("routes in live mode over D1 + R2", () => {
  it("track record equals the fixtures response (except mode)", async () => {
    // Live reads the wall clock, fixtures the pack's frozen time: pin the clock so time-dependent text agrees.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t.pack.now * 1000);
    let live: TrackRecord;
    let fixtures: TrackRecord;
    try {
      live = TrackRecord.parse(await (await app.request("/api/track-record", {}, liveEnv)).json());
      fixtures = TrackRecord.parse(await (await app.request("/api/track-record", {}, { MODE: "fixtures" })).json());
    } finally {
      vi.useRealTimers();
    }
    // Live links its real signatures to an explorer; fixtures mode does not.
    const strip = (tr: TrackRecord) => ({
      ...tr,
      generated_at: 0,
      verify: null,
      protocol: tr.protocol && { ...tr.protocol, explorer_url: null },
      latest_commit: tr.latest_commit && { ...tr.latest_commit, explorer_url: null },
    });
    expect(live.protocol?.explorer_url).toMatch(/^https:\/\/solscan\.io\/tx\//);
    expect({ ...strip(live), mode: "fixtures" }).toEqual(strip(fixtures));
    expect(live.verify.base_url).toBeNull();
  });

  it("proofs are recomputed from the R2 JSONL and match the stored root", async () => {
    const b = t.batches.find((x) => x.kind === "commit");
    const r = t.predictions.find((p) => p.record.batch === b?.batch_id)?.record;
    const res = await app.request(`/api/batches/${b?.batch_id}/proof/${r?.pool}/${r?.h}`, {}, liveEnv);
    expect(res.status).toBe(200);
    expect(ProofResponse.parse(await res.json()).root).toBe(b?.merkle_root);
  });

  it("markets feed: open and resolved questions, same over D1 and fixtures, cursor paging", async () => {
    const get = async (q: string, env: Record<string, unknown>) =>
      MarketsResponse.parse(await (await app.request(`/api/markets${q}`, {}, env)).json());
    const resolved = await get("?state=resolved&limit=200", liveEnv);
    const open = await get("?state=open&limit=200", liveEnv);
    expect(resolved.questions.length).toBeGreaterThan(0);
    expect(resolved.questions.every((x) => x.outcome !== null && x.outcome.records_url.endsWith(".jsonl"))).toBe(true);
    expect(open.questions.every((x) => x.outcome === null)).toBe(true);
    // every committed prediction appears exactly once across the two states (walk every page)
    const all = async (state: string) => {
      const ids: string[] = [];
      let cursor: string | null = "";
      while (cursor !== null) {
        const page = await get(
          `?state=${state}&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
          liveEnv,
        );
        ids.push(...page.questions.map((x) => x.id));
        cursor = page.next_cursor;
      }
      return ids;
    };
    const ids = [...(await all("resolved")), ...(await all("open"))];
    const committed = t.predictions.filter(
      (p) =>
        p.status === "committed" && t.batches.some((b) => b.batch_id === p.record.batch && b.status === "confirmed"),
    );
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBe(committed.length);
    for (const x of resolved.questions) {
      expect(x.resolves_at).toBeGreaterThan(x.t0);
      expect(x.outcome?.died === null).toBe(x.outcome?.status === "unresolvable");
    }
    // fixtures mode serves the same questions
    const fx = await get("?state=resolved&limit=200", { MODE: "fixtures" });
    expect(fx.questions).toEqual(resolved.questions);
    // paging: two pages of 3 equal the first 6
    const p1 = await get("?state=resolved&limit=3", liveEnv);
    const p2 = await get(`?state=resolved&limit=3&cursor=${encodeURIComponent(p1.next_cursor ?? "")}`, liveEnv);
    expect([...p1.questions, ...p2.questions].map((x) => x.id)).toEqual(
      resolved.questions.slice(0, 6).map((x) => x.id),
    );
    // head filter and bad input
    const h24 = await get("?state=resolved&h=24&limit=200", liveEnv);
    expect(h24.questions.every((x) => x.h === 24)).toBe(true);
    const older = await get("?state=resolved&min_offset_h=6&max_p=0.9&limit=200", liveEnv);
    expect(older.questions.every((x) => x.offset_h >= 6 && x.p_death <= 0.9)).toBe(true);
    expect(older.questions.length).toBeGreaterThan(0);
    expect((await get("?state=resolved&min_offset_h=6&max_p=0.9&limit=200", { MODE: "fixtures" })).questions).toEqual(
      older.questions,
    );
    expect((await app.request("/api/markets?min_offset_h=5", {}, liveEnv)).status).toBe(400);
    expect((await app.request("/api/markets?h=5", {}, liveEnv)).status).toBe(400);
    expect((await app.request("/api/markets?limit=1000", {}, liveEnv)).status).toBe(400);
  });

  it("serves model files byte-for-byte by hash; anything else is 404", async () => {
    const [hash, model] = Object.entries(t.pack.models)[0] ?? [];
    const res = await app.request(`/public/models/${hash}.json`, {}, liveEnv);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(JSON.stringify(model));
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect((await app.request(`/public/models/${"0".repeat(64)}.json`, {}, liveEnv)).status).toBe(404);
    expect((await app.request("/public/models/../batches/x.json", {}, liveEnv)).status).toBe(404);
    expect((await app.request(`/public/models/${hash?.toUpperCase()}.json`, {}, liveEnv)).status).toBe(404);
  });

  it("streams public files from R2 with an etag", async () => {
    const b = t.batches.find((x) => x.kind === "resolve");
    const res = await app.request(`/public/batches/${b?.batch_id}.jsonl`, {}, liveEnv);
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBeTruthy();
    expect(await res.text()).toBe(t.pack.files[`public/batches/${b?.batch_id}.jsonl`]);
  });

  it("serves public files only for confirmed batches (a sent / built batch's file stays private)", async () => {
    const { db, raw } = sqliteD1();
    await seed(raw, t);
    const b = t.batches.find((x) => x.kind === "commit");
    if (!b) throw new Error("no commit batch");
    raw.prepare("UPDATE batches SET status = 'sent' WHERE batch_id = ?").run(b.batch_id);
    const e = { MODE: "live", DB: db, PUBLIC: memoryR2(publicFiles(t)) };
    expect((await app.request(`/public/batches/${b.batch_id}.jsonl`, {}, e)).status).toBe(404);
    expect((await app.request(`/public/batches/${b.batch_id}.tx.json`, {}, e)).status).toBe(404);
    const other = t.batches.find((x) => x.kind === "commit" && x.batch_id !== b.batch_id);
    expect((await app.request(`/public/batches/${other?.batch_id}.jsonl`, {}, e)).status).toBe(200);
  });

  it("/api/model-runs lists failed builds too, and the latest activation is the active model (ADR 012)", async () => {
    const { db, raw } = sqliteD1();
    await seed(raw, t);
    const [h1, h2] = ["1".repeat(64), "2".repeat(64)] as const;
    const source = d1Source(db, memoryR2(publicFiles(t)));
    expect(await source.activatedModelHash()).toBeNull();
    const build =
      "INSERT INTO model_builds (run_date, status, model_hash, export_sha256, failures_json, created_at) VALUES (?, ?, ?, ?, ?, ?)";
    await db.prepare(build).bind("2026-12-16", "passed", h2, h1, "[]", 2).run();
    await db.prepare(build).bind("2026-12-15", "gate_failed", h1, h1, '["4 levels"]', 1).run();
    const activate =
      "INSERT INTO model_activations (model_hash, prev_model_hash, activated_at, source) VALUES (?, ?, ?, 'nightly')";
    await db.prepare(activate).bind(h1, h2, 1).run();
    await db.prepare(activate).bind(h2, h1, 2).run();
    expect(await source.activatedModelHash()).toBe(h2);
    const res = await app.request("/api/model-runs", {}, { ...liveEnv, DB: db });
    const runs = ModelRunsResponse.parse(await res.json());
    expect(runs.builds.map((b) => [b.run_date, b.status, b.failures])).toEqual([
      ["2026-12-16", "passed", []],
      ["2026-12-15", "gate_failed", ["4 levels"]],
    ]);
    expect(runs.builds[1]?.model_url).toBe(`/public/models/${h1}.json`);
    expect(runs.activations.map((x) => x.model_hash)).toEqual([h2, h1]);
  });

  it("/api/status reads gate usage the engine recorded in D1; the confirmatory result is read from D1", async () => {
    const { db, raw } = sqliteD1();
    await seed(raw, t);
    const e = { MODE: "live", DB: db, PUBLIC: memoryR2(publicFiles(t)) };
    const none = StatusResponse.parse(await (await app.request("/api/status", {}, e)).json());
    expect(none.gate).toEqual({ available: false, reason: "no gate usage recorded yet" });
    const usage = {
      v: 1,
      computed_at: 1796700000,
      credits_total: 1234,
      by_day: [{ day: "2026-12-07", category: "collector", credits: 1200, calls: 1200, errors: 3 }],
    };
    raw
      .prepare("INSERT INTO gate_usage_snapshots (computed_at, json) VALUES (?, ?)")
      .run(usage.computed_at, JSON.stringify(usage));
    const s = StatusResponse.parse(await (await app.request("/api/status", {}, e)).json());
    expect(s.gate).toEqual({ available: true, as_of: 1796700000, credits_total: 1234, by_day: usage.by_day });

    const result = {
      v: 1,
      computed_at: 1797306000,
      status: "not_evaluable",
      analysis_at: 1797292800,
      window_end_cutoff: 1797184800,
      head: 24,
      fallback_used: true,
      primary_sample: { n: 0, pools: 0, deaths: 0, survivals: 0 },
      hashes: [],
      rates_hashes: [],
      baseline_a_head_hashes: [],
      unverified_hashes: [],
      order_violations: [],
      resolve_batches: [],
      rows_sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      n: 0,
      pools: 0,
      deaths: 0,
      unresolvable: 0,
      unresolved: 0,
      dropped_no_pa: 0,
      brier_model: null,
      brier_a: null,
      delta_brier: null,
      ci_pool: null,
      ci_day: null,
      ci_used: null,
      resamples: 1000,
      seed: 20261203,
    };
    raw
      .prepare("INSERT INTO confirmatory_results (analysis_at, computed_at, json) VALUES (?, ?, ?)")
      .run(result.analysis_at, result.computed_at, JSON.stringify(result));
    const tr = TrackRecord.parse(await (await app.request("/api/track-record", {}, e)).json());
    expect(tr.confirmatory.result).toEqual(result);
    expect(tr.confirmatory.verdict).toMatch(/^Not evaluable/);
  });

  it("caches the track record and public files at the edge (caches.default) in live mode", async () => {
    const store = new Map<string, Response>();
    const puts: string[] = [];
    vi.stubGlobal("caches", {
      default: {
        match: async (req: Request) => store.get(req.url)?.clone(),
        put: async (req: Request, res: Response) => {
          if (!req.url.includes("/stale/")) puts.push(req.url); // stale copies: resilience.test.ts
          store.set(req.url, res);
        },
      },
    });
    try {
      const first = await app.request("/api/track-record", {}, liveEnv);
      expect(first.status).toBe(200);
      expect(puts).toEqual(["https://edge-cache.internal/live/api/track-record"]);
      const second = await app.request("/api/track-record", {}, liveEnv);
      expect(await second.json()).toEqual(await first.json());
      expect(puts).toHaveLength(1); // served from the cache
      const b = t.batches.find((x) => x.kind === "commit");
      await app.request(`/public/batches/${b?.batch_id}.jsonl`, {}, liveEnv);
      expect(puts).toHaveLength(2);
      // errors are not cached; fixtures mode never touches the cache
      await app.request("/public/batches/nope.jsonl", {}, liveEnv);
      await app.request("/api/track-record", {}, { MODE: "fixtures" });
      expect(puts).toHaveLength(2);
      // replay has its own entries: an answer cached in live (mode "live", no frozen_at) is never served in replay
      const replay = await app.request("/api/track-record", {}, { ...liveEnv, MODE: "replay" });
      expect(((await replay.json()) as { mode: string }).mode).toBe("replay");
      expect(puts.at(-1)).toBe("https://edge-cache.internal/replay/api/track-record");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("an empty database yields an explicit empty track record", async () => {
    const { db } = sqliteD1();
    const env = { MODE: "live", DB: db, PUBLIC: memoryR2({}) };
    const tr = TrackRecord.parse(await (await app.request("/api/track-record", {}, env)).json());
    expect(tr.empty).toBe(true);
    expect(tr.protocol).toBeNull();
    expect(tr.snapshots).toEqual({ nightly_at: null, hourly_at: null, metrics_from: null });
    expect(tr.confirmatory.result).toBeNull();
    expect(tr.heads.every((h) => h.pooled.sample === "no_data" && h.by_model.length === 0)).toBe(true);
    const list = BatchList.parse(await (await app.request("/api/batches", {}, env)).json());
    expect(list).toEqual({ batches: [], next_cursor: null });
  });
});

describe("fixtures/web/pack.json", () => {
  it("is valid and up to date with the generator (run `pnpm fixtures:web` after changing it)", async () => {
    const committed = FixturePack.parse(
      JSON.parse(
        readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../../fixtures/web/pack.json"), "utf8"),
      ),
    );
    expect(committed).toEqual(await buildWebFixtures());
  }, 30_000);
});
