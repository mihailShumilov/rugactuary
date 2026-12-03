import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BatchList, ProofResponse, TrackRecord } from "@rug-actuary/core";
import { beforeAll, describe, expect, it } from "vitest";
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
    const live = TrackRecord.parse(await (await app.request("/api/track-record", {}, liveEnv)).json());
    const fixtures = TrackRecord.parse(await (await app.request("/api/track-record", {}, { MODE: "fixtures" })).json());
    expect({ ...live, generated_at: 0, mode: "fixtures", verify: null }).toEqual({
      ...fixtures,
      generated_at: 0,
      verify: null,
    });
    expect(live.verify.base_url).toBeNull();
  });

  it("proofs are recomputed from the R2 JSONL and match the stored root", async () => {
    const b = t.batches.find((x) => x.kind === "commit");
    const r = t.predictions.find((p) => p.record.batch === b?.batch_id)?.record;
    const res = await app.request(`/api/batches/${b?.batch_id}/proof/${r?.pool}/${r?.h}`, {}, liveEnv);
    expect(res.status).toBe(200);
    expect(ProofResponse.parse(await res.json()).root).toBe(b?.merkle_root);
  });

  it("streams public files from R2 with an etag", async () => {
    const b = t.batches.find((x) => x.kind === "resolve");
    const res = await app.request(`/public/batches/${b?.batch_id}.jsonl`, {}, liveEnv);
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBeTruthy();
    expect(await res.text()).toBe(t.pack.files[`public/batches/${b?.batch_id}.jsonl`]);
  });

  it("an empty database yields an explicit empty track record", async () => {
    const { db } = sqliteD1();
    const env = { MODE: "live", DB: db, PUBLIC: memoryR2({}) };
    const tr = TrackRecord.parse(await (await app.request("/api/track-record", {}, env)).json());
    expect(tr.empty).toBe(true);
    expect(tr.protocol).toBeNull();
    expect(tr.snapshot_at).toBeNull();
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
