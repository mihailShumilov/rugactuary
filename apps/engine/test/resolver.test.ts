import { env } from "cloudflare:workers";
import type { AcquireResult, Gate } from "@rug-actuary/coingecko";
import {
  buildBatch,
  buildPredictionRecords,
  canonicalize,
  commitBatchesHash,
  computeModelHash,
  type DecisionPointInput,
  formatBrier,
  type HeadH,
  type HeadInput,
  HOUR_S,
  leafHash,
  OutcomeRecord,
  type PredictionRecord,
  parseBatchJsonl,
  predictionId,
  resolveBatchBrier,
  sha256Hex,
  toHex,
  windowEnd,
} from "@rug-actuary/core";
import { type CommitStatus, modelMemo, type PreparedMemo, type Signature } from "@rug-actuary/solana";
import { beforeEach, describe, expect, it } from "vitest";
import { makeClient } from "../src/collector/cg";
import { advanceBatch, batchFileKey, manifestKey } from "../src/committer/committer";
import { D1CommitterStore } from "../src/committer/d1-store";
import { modelCommitRefusal } from "../src/committer/model-guard";
import type { Chain, LogFields } from "../src/committer/ports";
import { r2PublicFiles } from "../src/committer/runtime";
import {
  computeMetricsSnapshot,
  loadRatesHashes,
  ModelKindUnknown,
  runConfirmatoryOnce,
  writeMetricsSnapshot,
} from "../src/resolver/metrics";
import { type ResolverDeps, resolveBatchId, resolveTick } from "../src/resolver/resolve";
import { runResolveCron } from "../src/resolver/runtime";

const S = 1_796_300_000 + 1234; // commit block_time
const T0 = S - 900;
const E24 = windowEnd(S, 24);
const MODEL = "c".repeat(64);
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const pool = (i: number) => `R${B58[i % 58]}${"1".repeat(42)}`;
const PRICE = 0.000123;
const RESERVE = 40_000;

const okGate: Gate = { acquire: async () => ({ ok: true }) as AcquireResult, record: async () => {} };
const budgetGate: Gate = {
  acquire: async () => ({ ok: false, budgetExceeded: "daily" }) as AcquireResult,
  record: async () => {},
};
const logs: Array<{ event: string; fields: LogFields }> = [];

type Candles = number[][];
/** OHLCV route: per pool either candles (newest first, like the API) or an HTTP status. */
function ohlcvFetch(byPool: Map<string, Candles | number>, calls: string[]) {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    calls.push(url.pathname + url.search);
    const m = url.pathname.match(/\/pools\/([^/]+)\/ohlcv\/hour$/);
    const v = m ? byPool.get(m[1] as string) : undefined;
    if (v === undefined || typeof v === "number") return new Response("nope", { status: v ?? 404 });
    return new Response(
      JSON.stringify({ data: { id: "x", type: "ohlcv_request_response", attributes: { ohlcv_list: v } }, meta: {} }),
      { status: 200 },
    );
  }) as typeof fetch;
}

/** Hourly candles for c ∈ [e − n h, e − 1 h], newest first; plus one candle at c = e (must be ignored). */
function candles(e: number, n: number, close: (k: number) => number, vol = 50): Candles {
  const out: Candles = [[e, 9, 9, 9, 9, 1e6]];
  for (let k = 1; k <= n; k++) out.push([e - k * HOUR_S, 1, 1, 1, close(k), vol]);
  return out;
}

function deps(now: number, byPool: Map<string, Candles | number>, calls: string[], gate: Gate = okGate): ResolverDeps {
  return {
    db: env.DB,
    cg: makeClient({ apiKey: "test-key", gate, raw: env.RAW, fetchImpl: ohlcvFetch(byPool, calls) }),
    store: new D1CommitterStore(env.DB),
    now: () => now,
    log: (_l, event, fields = {}) => logs.push({ event, fields }),
    protocolHash: "e".repeat(64),
    publicBaseUrl: "https://ra.example",
  };
}

const head: HeadInput = { pDeath: 0.3, pA: 0.25, pB: null, lgd: 0.9, elFrac: 0.3 };

/** A confirmed commit batch with one decision point (3 heads) per pool index. */
async function seedCommitted(batch: string, pools: number[], blockTime = S): Promise<PredictionRecord[]> {
  await env.DB.prepare(
    `INSERT INTO batches (batch_id, kind, created_at, n, merkle_root, memo, status, tx_sig, slot, block_time)
     VALUES (?, 'commit', ?, ?, ?, 'RA1|commit|x', 'confirmed', 'sig', 1, ?)`,
  )
    .bind(batch, blockTime - 60, pools.length * 3, "0".repeat(64), blockTime)
    .run();
  const all: PredictionRecord[] = [];
  for (const i of pools) {
    const dp: DecisionPointInput = {
      batch,
      pool: pool(i),
      mint: `M${"1".repeat(42)}`,
      dex: "pumpswap",
      quote: "SOL",
      t0: T0,
      offsetH: 6,
      model: MODEL,
      fv: "F1",
      lv: "L1",
      featuresSha256: "d".repeat(64),
      gtScoreT0: 40,
      priceT0: PRICE,
      reserveT0: RESERVE,
    };
    const recs = buildPredictionRecords(dp, { 24: head, 72: head, 168: { ...head, pDeath: 0.6 } });
    for (const r of recs) {
      const jcs = canonicalize(r);
      await env.DB.prepare(
        `INSERT INTO predictions (id, batch_id, pool_address, t0, offset_h, h, status, model_hash, feature_version,
          label_version, p_death, el_frac, lgd, price_t0, reserve_t0, gt_score_t0, record_jcs, leaf_hash)
         VALUES (?, ?, ?, ?, ?, ?, 'committed', ?, 'F1', 'L1', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          predictionId(batch, r.pool, r.h),
          batch,
          r.pool,
          T0,
          6,
          r.h,
          MODEL,
          r.p_death,
          r.el_frac,
          r.lgd,
          r.price_t0,
          r.reserve_t0,
          r.gt_score_t0,
          jcs,
          toHex(await leafHash(new TextEncoder().encode(jcs))),
        )
        .run();
      all.push(r);
    }
  }
  return all;
}

async function observe(
  p: string,
  e: number,
  kind: "end" | "recheck",
  at: number,
  present: boolean,
  reserve: number | null,
) {
  await env.DB.prepare(
    `INSERT INTO reserve_observations (pool_address, e, kind, observed_at, present, reserve_usd) VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(p, e, kind, at, present ? 1 : 0, reserve)
    .run();
}

const outcome = (id: string) =>
  env.DB.prepare("SELECT * FROM outcomes WHERE prediction_id = ?").bind(id).first<Record<string, unknown>>();
const ohlcvRow = (id: string) =>
  env.DB.prepare("SELECT * FROM resolver_ohlcv WHERE prediction_id = ?").bind(id).first<Record<string, unknown>>();

class FakeChain implements Chain {
  readonly address = "Comm1tter11111111111111111111111111111111111";
  memos: string[] = [];
  async prepare(memo: string): Promise<PreparedMemo> {
    this.memos.push(memo);
    return {
      signature: `rsig${this.memos.length}${"x".repeat(60)}` as Signature,
      wire: "AA==" as PreparedMemo["wire"],
      lastValidBlockHeight: 1000n,
      computeUnitLimit: 20_000,
      microLamports: 1_000n,
      unitsConsumed: 5_000n,
    };
  }
  async send(p: PreparedMemo): Promise<Signature> {
    return p.signature;
  }
  async status(signature: Signature): Promise<CommitStatus> {
    return { state: "confirmed", signature, slot: 77n, blockTime: E24 + 5000 };
  }
  async wait(signature: Signature): Promise<CommitStatus> {
    return this.status(signature);
  }
  async balance(): Promise<bigint> {
    return 50_000_000n;
  }
}

beforeEach(async () => {
  for (const t of ["outcomes", "resolver_ohlcv", "reserve_observations", "predictions", "batches", "metrics_snapshots"])
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  logs.length = 0;
});

describe("resolver", () => {
  it("happy path: price death and alive rows, one resolve batch for the 24 h head, committed with its memo", async () => {
    const batch = "c-2026-12-03T10:15Z-cccccccc";
    const recs = await seedCommitted(batch, [1, 2]);
    const [alivePool, deadPool] = [pool(1), pool(2)];
    const byPool = new Map<string, Candles | number>([
      [alivePool, candles(E24, 26, () => PRICE)],
      [deadPool, candles(E24, 26, (k) => (k <= 3 ? PRICE / 20 : PRICE))],
    ]);
    await observe(alivePool, E24, "end", E24 + 60, true, 35_000);
    await observe(deadPool, E24, "end", E24 + 60, true, 35_000);

    // Before e + 1 h nothing is attempted.
    const calls: string[] = [];
    const early = await resolveTick(deps(E24 + 3000, byPool, calls));
    expect(calls).toHaveLength(0);
    expect(early.candidates).toBe(0);

    const now = E24 + HOUR_S + 420;
    const s = await resolveTick(deps(now, byPool, calls));
    expect(s).toMatchObject({ ohlcvCalls: 2, ohlcvValid: 2, dead: 1, alive: 1, unresolvable: 0, invalid: 0 });
    expect(calls).toHaveLength(2);
    const q = new URL(`https://x${calls[0]}`).searchParams;
    expect(Object.fromEntries(q)).toMatchObject({
      aggregate: "1",
      currency: "usd",
      token: "base",
      include_empty_intervals: "true",
      before_timestamp: String(E24),
      limit: "26",
    });

    const aliveId = predictionId(batch, alivePool, 24);
    const deadId = predictionId(batch, deadPool, 24);
    expect(await outcome(aliveId)).toMatchObject({ status: "alive", died: 0, end_reserve_usd: 35_000, h: 24 });
    expect(await outcome(deadId)).toMatchObject({
      status: "dead",
      death_reason: "price",
      death_time: E24 - 2 * HOUR_S,
      end_price_ratio: 0.05,
      reserve_observed_at: E24 + 60,
    });
    const ohlcv = await ohlcvRow(aliveId);
    expect(ohlcv).toMatchObject({ status: "valid", attempts: 1 });
    expect(await env.RAW.head(ohlcv?.raw_key as string)).not.toBeNull();

    // One resolve batch (24 h head), built with the batch Brier and the for= hash.
    expect(s.batches).toHaveLength(1);
    const rid = s.batches[0] as string;
    expect(rid).toMatch(/^r-.*-24h$/);
    const brow = await env.DB.prepare("SELECT * FROM batches WHERE batch_id = ?")
      .bind(rid)
      .first<Record<string, unknown>>();
    const outs = [await outcome(aliveId), await outcome(deadId)].map((o) =>
      OutcomeRecord.parse(JSON.parse(o?.record_jcs as string)),
    );
    const built = await buildBatch(outs);
    const pmap = new Map(recs.map((r) => [predictionId(r.batch, r.pool, r.h), r.p_death]));
    const { brier } = resolveBatchBrier(outs, pmap);
    expect(brier).toBeCloseTo(((0.3 - 0) ** 2 + (0.3 - 1) ** 2) / 2, 12);
    const forHash = (await commitBatchesHash([batch])).slice(0, 12);
    expect(brow).toMatchObject({ kind: "resolve", status: "built", n: 2, merkle_root: built.root });
    expect(brow?.memo).toBe(`RA1|resolve|${rid}|${built.root}|n=2|brier=${formatBrier(brier)}|for=${forHash}`);

    // The committer writes the outcomes JSONL before the send and confirms.
    const cdeps = {
      store: new D1CommitterStore(env.DB),
      files: r2PublicFiles(env.PUBLIC),
      chain: new FakeChain(),
      now: () => now,
      log: () => {},
      protocolHash: "e".repeat(64),
      publicBaseUrl: "https://ra.example",
    };
    const store = new D1CommitterStore(env.DB);
    const res = await advanceBatch(cdeps, (await store.getBatch(rid)) ?? expect.fail("no batch"));
    expect(res.state).toBe("confirmed");
    const file = await env.PUBLIC.get(batchFileKey(rid));
    const parsed = parseBatchJsonl(new Uint8Array(await (file as R2ObjectBody).arrayBuffer()));
    expect((await buildBatch(parsed)).root).toBe(built.root);

    // A confirmed resolve batch whose files were lost gets them re-written (no re-send).
    await env.PUBLIC.delete([batchFileKey(rid), manifestKey(rid)]);
    const repaired = await advanceBatch(cdeps, (await store.getBatch(rid)) ?? expect.fail("no batch"));
    expect(repaired.state).toBe("confirmed");
    expect(cdeps.chain.memos).toHaveLength(1);
    const refile = await env.PUBLIC.get(batchFileKey(rid));
    expect((await buildBatch(parseBatchJsonl(new Uint8Array(await (refile as R2ObjectBody).arrayBuffer())))).root).toBe(
      built.root,
    );
    expect(await env.PUBLIC.head(manifestKey(rid))).not.toBeNull();

    // Idempotent: a second run makes no call and writes nothing new.
    const again = await resolveTick(deps(now + 60, byPool, calls));
    expect(calls).toHaveLength(2);
    expect(again.batches).toHaveLength(0);
    expect(again.candidates).toBe(0);
  });

  it("delisted: three failed OHLCV attempts, absent at e and at the re-check", async () => {
    const batch = "c-2026-12-03T10:30Z-cccccccc";
    await seedCommitted(batch, [3]);
    const p = pool(3);
    const id = predictionId(batch, p, 24);
    const byPool = new Map<string, Candles | number>([[p, 404]]);
    const calls: string[] = [];
    await observe(p, E24, "end", E24 + 120, false, null);

    const runAt = async (dt: number) => resolveTick(deps(E24 + dt, byPool, calls));
    await runAt(HOUR_S + 420);
    expect(calls).toHaveLength(1);
    await runAt(2 * HOUR_S + 420); // not due
    expect(calls).toHaveLength(1);
    await runAt(6 * HOUR_S + 420);
    expect(calls).toHaveLength(2);
    const third = await runAt(24 * HOUR_S + 420);
    expect(calls).toHaveLength(3);
    expect(await ohlcvRow(id)).toMatchObject({ status: "failed", attempts: 3, last_error: "http_404" });
    expect(third.waiting).toBeGreaterThan(0); // waiting for the re-check window
    expect(await outcome(id)).toBeNull();

    // The first successful response in [e + 24 h, e + 26 h] is the re-check: no need to wait for the window end.
    await observe(p, E24, "recheck", E24 + 24 * HOUR_S + 900, false, null);
    const done = await runAt(25 * HOUR_S + 420);
    expect(done.dead).toBe(1);
    expect(calls).toHaveLength(3);
    expect(await outcome(id)).toMatchObject({
      status: "dead",
      death_reason: "delisted",
      death_time: E24,
      end_price: null,
    });
  });

  it("unresolvable: ohlcv after 3 attempts when the pool is present at e", async () => {
    const batch = "c-2026-12-03T10:45Z-cccccccc";
    await seedCommitted(batch, [4]);
    const p = pool(4);
    const id = predictionId(batch, p, 24);
    const byPool = new Map<string, Candles | number>([[p, []]]); // empty series every time
    const calls: string[] = [];
    await observe(p, E24, "end", E24 + 60, true, 30_000);
    for (const dt of [1, 6, 23]) await resolveTick(deps(E24 + dt * HOUR_S + 420, byPool, calls));
    expect(calls).toHaveLength(2);
    expect(await outcome(id)).toBeNull();
    const s = await resolveTick(deps(E24 + 24 * HOUR_S + 420, byPool, calls));
    expect(calls).toHaveLength(3);
    expect(s.unresolvable).toBe(1);
    expect(await outcome(id)).toMatchObject({
      status: "unresolvable",
      reason: "ohlcv",
      died: null,
      end_reserve_usd: 30_000,
    });
    const row = await ohlcvRow(id);
    expect(row).toMatchObject({ last_error: "empty" });
    const log = JSON.parse(row?.attempts_log as string) as { at: number; error: string }[];
    expect(log.map((x) => x.at - E24)).toEqual([1, 6, 24].map((k) => k * HOUR_S + 420));
    expect(log.every((x) => x.error === "empty")).toBe(true);
  });

  it("unresolvable: reserve when the collector has no observation in [e, e + 2 h]", async () => {
    const batch = "c-2026-12-03T11:00Z-cccccccc";
    await seedCommitted(batch, [5]);
    const p = pool(5);
    const id = predictionId(batch, p, 24);
    const byPool = new Map<string, Candles | number>([[p, candles(E24, 26, () => PRICE)]]);
    const calls: string[] = [];
    const first = await resolveTick(deps(E24 + HOUR_S + 420, byPool, calls));
    expect(first.waiting).toBe(1);
    expect(await outcome(id)).toBeNull();
    const second = await resolveTick(deps(E24 + 3 * HOUR_S + 420, byPool, calls));
    expect(second.unresolvable).toBe(1);
    expect(calls).toHaveLength(1); // the stored series is reused
    expect(await outcome(id)).toMatchObject({ status: "unresolvable", reason: "reserve", reserve_observed_at: null });
  });

  it("a budget refusal is not an attempt and never labels a row", async () => {
    const batch = "c-2026-12-03T11:15Z-cccccccc";
    await seedCommitted(batch, [6]);
    const p = pool(6);
    const id = predictionId(batch, p, 24);
    const byPool = new Map<string, Candles | number>([[p, candles(E24, 26, () => PRICE / 100)]]);
    const calls: string[] = [];
    const refused = await resolveTick(deps(E24 + 24 * HOUR_S + 420, byPool, calls, budgetGate));
    expect(refused.ohlcvStopped).toBe("budget:daily");
    expect(calls).toHaveLength(0);
    expect(await ohlcvRow(id)).toBeNull();
    expect(await outcome(id)).toBeNull();
    const ok = await resolveTick(deps(E24 + 25 * HOUR_S + 420, byPool, calls));
    expect(ok.dead).toBe(1);
    expect(await outcome(id)).toMatchObject({ status: "dead", death_reason: "price" });
  });

  it("seals one batch per head and re-seals orphaned outcomes", async () => {
    const batch = "c-2026-12-03T11:30Z-cccccccc";
    await seedCommitted(batch, [7]);
    // A second commit whose 72 h head matures in the same hour as the first one's 24 h head.
    const batch2 = "c-2026-12-01T11:30Z-cccccccc";
    await seedCommitted(batch2, [8], S - 48 * HOUR_S);
    const byPool = new Map<string, Candles | number>([
      [pool(7), candles(E24, 26, () => PRICE / 100)],
      [pool(8), candles(E24, 74, () => PRICE / 100)],
    ]);
    const calls: string[] = [];
    const s = await resolveTick(deps(E24 + HOUR_S + 420, byPool, calls));
    // pool 8: its 24 h head (e − 48 h) and its 72 h head; pool 7: its 24 h head
    expect(s.dead).toBe(3);
    expect(s.batches.map((b) => b.slice(-4)).sort()).toEqual(["-24h", "-72h"]);
    for (const b of s.batches) {
      const heads = await env.DB.prepare("SELECT DISTINCT h FROM outcomes WHERE resolve_batch_id = ?").bind(b).all();
      expect(heads.results).toHaveLength(1);
    }

    // Orphan: outcomes with a batch id that was never sealed get sealed by a later run.
    const orphanId = "r-2026-12-04T00:00:00Z-24h";
    const rec = OutcomeRecord.parse(
      JSON.parse(((await outcome(predictionId(batch, pool(7), 24))) as { record_jcs: string }).record_jcs),
    );
    await env.DB.prepare("UPDATE outcomes SET resolve_batch_id = ? WHERE prediction_id = ?")
      .bind(orphanId, rec.prediction_id)
      .run();
    const later = await resolveTick(deps(E24 + 3 * HOUR_S, byPool, calls));
    expect(later.batches).toContain(orphanId);
  });

  it("metrics snapshot: per (head, model) and pooled cells with bounds; nightly adds bootstrap CIs", async () => {
    const batch = "c-2026-12-03T11:45Z-cccccccc";
    await seedCommitted(batch, [9, 10]);
    const byPool = new Map<string, Candles | number>([
      [pool(9), candles(E24, 26, () => PRICE)],
      [pool(10), candles(E24, 26, () => PRICE / 100)],
    ]);
    await observe(pool(9), E24, "end", E24 + 60, true, 35_000);
    await resolveTick(deps(E24 + HOUR_S + 420, byPool, []));
    const now = E24 + 2 * HOUR_S;
    // Outcomes in a resolve batch that is not confirmed on-chain yet count as pending, not resolved.
    const unconfirmed = await computeMetricsSnapshot(env.DB, now, { bootstrap: false });
    expect(unconfirmed.cells.find((c) => c.h === 24 && c.model_hash === MODEL)).toMatchObject({ pending: 2 });
    expect(unconfirmed.cells.find((c) => c.h === 24 && c.model_hash === MODEL)?.metrics.n).toBe(0);
    await env.DB.prepare("UPDATE batches SET status = 'confirmed' WHERE kind = 'resolve'").run();
    await writeMetricsSnapshot(env.DB, now, () => {}, { bootstrap: false });
    const row = await env.DB.prepare("SELECT json FROM metrics_snapshots WHERE computed_at = ?")
      .bind(now)
      .first<{ json: string }>();
    const snap = JSON.parse(row?.json ?? "{}");
    const cell24 = snap.cells.find(
      (c: { h: number; model_hash: string | null }) => c.h === 24 && c.model_hash === MODEL,
    );
    expect(cell24).toMatchObject({ committed: 2, pending: 0 });
    expect(cell24.metrics).toMatchObject({
      n: 2,
      resolved: 2,
      deaths: 1,
      survivals: 1,
      auc: 0.5,
      sufficient_sample: false,
    });
    expect(cell24.metrics.brier).toBeCloseTo(((0.3 - 0) ** 2 + (0.3 - 1) ** 2) / 2, 12);
    expect(cell24.metrics.delta_brier_a).toBeCloseTo(cell24.metrics.brier - (0.25 ** 2 + 0.75 ** 2) / 2, 12);
    const pooled168 = snap.cells.find(
      (c: { h: number; model_hash: string | null }) => c.h === 168 && c.model_hash === null,
    );
    expect(pooled168).toMatchObject({ committed: 2, pending: 2, overdue: 0 });
    const late = await computeMetricsSnapshot(env.DB, E24 + 27 * HOUR_S, { bootstrap: false });
    expect(late.cells.find((c) => c.h === 72 && c.model_hash === null)).toMatchObject({ pending: 2, overdue: 0 });
    const later = await computeMetricsSnapshot(env.DB, windowEnd(S, 168) + 27 * HOUR_S, { bootstrap: false });
    expect(later.cells.find((c) => c.h === 168 && c.model_hash === null)).toMatchObject({ overdue: 2 });
    expect(pooled168.metrics.brier).toBeNull();
    const nightly = await computeMetricsSnapshot(env.DB, now, { bootstrap: true, resamples: 50 });
    const n24 = nightly.cells.find((c) => c.h === (24 as HeadH) && c.model_hash === MODEL);
    expect(n24?.ci_pool?.brier).not.toBeNull();
    expect(n24?.ci_day?.brier?.lo).toBeCloseTo(n24?.metrics.brier as number, 12); // one commit day
  });

  it("resolve cron wiring: resolves through the gate, stores the hourly snapshot, no committer without secrets", async () => {
    const batch = "c-2026-12-03T12:00Z-cccccccc";
    await seedCommitted(batch, [11]);
    const byPool = new Map<string, Candles | number>([[pool(11), candles(E24, 26, () => PRICE / 100)]]);
    const calls: string[] = [];
    const now = E24 + HOUR_S + 420;
    const withKey = Object.assign(Object.create(env) as Env, { COINGECKO_API_KEY: "test-key" });
    const summary = await runResolveCron(withKey, () => {}, { fetchImpl: ohlcvFetch(byPool, calls), now: () => now });
    expect(summary).toMatchObject({ dead: 1, ohlcvCalls: 1 });
    const b = await env.DB.prepare("SELECT status FROM batches WHERE kind = 'resolve'").first<{ status: string }>();
    expect(b?.status).toBe("built");
    const snap = await env.DB.prepare("SELECT json FROM metrics_snapshots WHERE computed_at = ?").bind(now).first();
    expect(snap).not.toBeNull();
  });

  it("an outcome never joins a resolve batch that an overlapping run already sealed", async () => {
    const batch = "c-2026-12-03T12:15Z-cccccccc";
    await seedCommitted(batch, [12]);
    const id = predictionId(batch, pool(12), 24);
    const byPool = new Map<string, Candles | number>([[pool(12), candles(E24, 26, () => PRICE / 100)]]);
    const now = E24 + HOUR_S + 420;
    // The overlapping run sealed this run's batch id first (e.g. via sealOrphans).
    const rid = resolveBatchId(now, 24);
    await env.DB.prepare(
      "INSERT INTO batches (batch_id, kind, created_at, n, merkle_root, memo, status) VALUES (?, 'resolve', ?, 1, ?, 'RA1|x', 'built')",
    )
      .bind(rid, now, "0".repeat(64))
      .run();
    const s = await resolveTick(deps(now, byPool, []));
    expect(s.dead).toBe(0);
    expect(s.batches).toHaveLength(0);
    expect(await outcome(id)).toBeNull();
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM outcomes WHERE resolve_batch_id = ?").bind(rid).first();
    expect(n).toEqual({ n: 0 });
    // The next run labels it into its own batch.
    const next = await resolveTick(deps(now + HOUR_S, byPool, []));
    expect(next.dead).toBe(1);
    expect((await outcome(id))?.resolve_batch_id).toBe(resolveBatchId(now + HOUR_S, 24));
  });

  it("a permanently invalid row is marked invalid, leaves the candidates, and is counted in metrics", async () => {
    const batch = "c-2026-12-03T12:30Z-cccccccc";
    await seedCommitted(batch, [13]);
    const id = predictionId(batch, pool(13), 24);
    await env.DB.prepare("UPDATE predictions SET record_jcs = ? WHERE id = ?")
      .bind(JSON.stringify({ v: 2 }), id)
      .run();
    const now = E24 + HOUR_S + 420;
    const s = await resolveTick(deps(now, new Map(), []));
    expect(s).toMatchObject({ invalid: 1, candidates: 1 });
    expect(await ohlcvRow(id)).toMatchObject({ status: "invalid" });
    expect(String((await ohlcvRow(id))?.last_error)).toMatch(/^invalid:ZodError/);
    const again = await resolveTick(deps(now + HOUR_S, new Map(), []));
    expect(again).toMatchObject({ invalid: 0, candidates: 0 });
    const snap = await computeMetricsSnapshot(env.DB, now + HOUR_S, { bootstrap: false });
    expect(snap.cells.find((c) => c.h === 24 && c.model_hash === null)).toMatchObject({ pending: 1, invalid: 1 });
  });
});

describe("confirmatory test (protocol P1 §7), stored once", () => {
  const AT = 1_797_292_800;
  /** A content-addressed model.json of `kind` in R2 PUBLIC; returns its hash. */
  async function putModel(kind: "rates" | "lightgbm", tag: string, baselineAHeads: number[] = [168]): Promise<string> {
    const head = (h: number) => ({ kind: baselineAHeads.includes(h) ? "baseline_a" : "lightgbm" });
    const body: Record<string, unknown> =
      kind === "rates" ? { kind, tag } : { kind, tag, heads: { "24": head(24), "72": head(72), "168": head(168) } };
    const hash = await computeModelHash(body);
    await env.PUBLIC.put(`public/models/${hash}.json`, JSON.stringify({ ...body, model_hash: hash }));
    return hash;
  }
  async function useModel(batch: string, hash: string) {
    await env.DB.prepare("UPDATE predictions SET model_hash = ? WHERE batch_id = ?").bind(hash, batch).run();
  }
  async function resolveBatch(id: string, status: "confirmed" | "built", blockTime: number) {
    await env.DB.prepare(
      `INSERT INTO batches (batch_id, kind, created_at, n, merkle_root, memo, status, tx_sig, slot, block_time)
       VALUES (?, 'resolve', ?, 1, ?, 'RA1|resolve|x', ?, 'sig', 1, ?)`,
    )
      .bind(id, blockTime - 100, "0".repeat(64), status, blockTime)
      .run();
  }
  async function outcome(
    batch: string,
    i: number,
    status: "dead" | "alive",
    resolvedAt: number,
    rb: string,
    h: 24 | 72 = 72,
  ) {
    await env.DB.prepare(
      `INSERT INTO outcomes (prediction_id, label_version, h, status, died, resolved_at, resolve_batch_id)
       VALUES (?, 'L1', ?, ?, ?, ?, ?)`,
    )
      .bind(predictionId(batch, pool(i), h), h, status, status === "dead" ? 1 : 0, resolvedAt, rb)
      .run();
  }

  it("is a no-op before the analysis time, selects by resolve-batch confirmation time, stores one immutable row", async () => {
    const main = await putModel("lightgbm", "main-1");
    const batch = "c-2026-12-03T13:00Z-cccccccc";
    await seedCommitted(batch, [20, 21, 22, 23, 26]);
    await useModel(batch, main);
    await resolveBatch("r-conf", "confirmed", AT - 50);
    await resolveBatch("r-late", "confirmed", AT + 50); // confirmed on-chain after the analysis time
    await resolveBatch("r-built", "built", AT - 50);
    await outcome(batch, 20, "dead", AT - 10, "r-conf");
    await outcome(batch, 21, "alive", AT - 10, "r-conf");
    await outcome(batch, 22, "alive", AT - 3600, "r-late"); // resolved before T, batch confirmed after T: out
    await outcome(batch, 23, "alive", AT - 10, "r-built"); // resolve batch not confirmed: out
    await outcome(batch, 26, "dead", AT + 10, "r-conf"); // resolved_at after T, batch confirmed before T: in

    expect(await runConfirmatoryOnce(env.DB, AT - 1, () => {}, { analysisAt: AT, bucket: env.PUBLIC })).toBeNull();
    const r = await runConfirmatoryOnce(env.DB, AT + 3600, () => {}, {
      analysisAt: AT,
      resamples: 20,
      bucket: env.PUBLIC,
    });
    // 72 h: 3 eligible rows (20, 21, 26), below the minimum sample → the 24 h fallback (no outcomes yet).
    expect(r).toMatchObject({
      status: "not_evaluable",
      head: 24,
      fallback_used: true,
      primary_sample: { n: 3, pools: 3, deaths: 2, survivals: 1 },
      n: 0,
      unresolved: 5,
      hashes: [main],
      rates_hashes: [],
      order_violations: [],
      unverified_hashes: [],
      resolve_batches: [],
      dropped_no_pa: 0,
      ci_pool: null,
      window_end_cutoff: AT - 30 * 3600,
    });
    expect(r?.rows_sha256).toBe(await sha256Hex(""));
    expect(await runConfirmatoryOnce(env.DB, AT + 7200, () => {}, { analysisAt: AT, bucket: env.PUBLIC })).toBeNull();
    const rows = await env.DB.prepare("SELECT computed_at, json FROM confirmatory_results WHERE analysis_at = ?")
      .bind(AT)
      .all<{ computed_at: number; json: string }>();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0]?.computed_at).toBe(AT + 3600);
    await expect(
      env.DB.prepare("UPDATE confirmatory_results SET json = '{}' WHERE analysis_at = ?").bind(AT).run(),
    ).rejects.toThrow(/immutable/);
    await expect(
      env.DB.prepare("DELETE FROM confirmatory_results WHERE analysis_at = ?").bind(AT).run(),
    ).rejects.toThrow(/immutable/);
  });

  it("leaves rows of rates models out, with kinds verified against the content hash", async () => {
    const rates = await putModel("rates", "m0");
    const batch = "c-2026-12-03T13:15Z-cccccccc";
    await seedCommitted(batch, [24, 25]);
    await useModel(batch, rates);
    await resolveBatch("r-conf2", "confirmed", AT - 50);
    await outcome(batch, 24, "dead", AT - 10, "r-conf2");
    await outcome(batch, 25, "alive", AT - 10, "r-conf2");
    expect(await loadRatesHashes(env.PUBLIC, [rates, "e".repeat(64)], () => {})).toEqual(new Set([rates]));
    const r = await runConfirmatoryOnce(env.DB, AT + 3600, () => {}, { analysisAt: AT + 1, bucket: env.PUBLIC });
    expect(r).toMatchObject({ status: "not_evaluable", n: 0, hashes: [], rates_hashes: [rates] });
    const snap = await writeMetricsSnapshot(env.DB, AT + 3600, () => {}, { bootstrap: false, bucket: env.PUBLIC });
    const pooled72 = snap.cells.find((c) => c.h === 72 && c.model_hash === null);
    expect(pooled72?.baseline_a_hashes).toEqual([]);
    expect(pooled72?.metrics).toMatchObject({ n: 2, n_a: 0, delta_brier_a: null });
  });

  it("throws and stores nothing while any committed hash's kind cannot be verified; the next run retries", async () => {
    const batch = "c-2026-12-03T13:30Z-cccccccc";
    await seedCommitted(batch, [27, 28]); // committed under MODEL, which has no model.json
    await resolveBatch("r-conf3", "confirmed", AT - 50);
    await outcome(batch, 27, "dead", AT - 10, "r-conf3");
    await outcome(batch, 28, "alive", AT - 10, "r-conf3");
    const at = AT + 2;
    const run = () => runConfirmatoryOnce(env.DB, at + 3600, () => {}, { analysisAt: at, bucket: env.PUBLIC });
    await expect(run()).rejects.toThrow(ModelKindUnknown);
    await expect(runConfirmatoryOnce(env.DB, at + 3600, () => {}, { analysisAt: at })).rejects.toThrow(
      ModelKindUnknown,
    );
    // A model.json that does not hash to its name is refused too.
    await env.PUBLIC.put(`public/models/${MODEL}.json`, JSON.stringify({ kind: "rates", model_hash: MODEL }));
    try {
      await expect(run()).rejects.toThrow(/does not hash/);
      expect(await loadRatesHashes(env.PUBLIC, [MODEL], () => {})).toEqual(new Set()); // snapshots: fail-open
    } finally {
      await env.PUBLIC.delete(`public/models/${MODEL}.json`);
    }
    const stored = await env.DB.prepare("SELECT 1 FROM confirmatory_results WHERE analysis_at = ?").bind(at).first();
    expect(stored).toBeNull();
    // Still unverified at the §7 deadline (analysis + 12 h): stored as a protocol failure, not "not evaluable".
    const at2 = AT + 5;
    expect(
      await runConfirmatoryOnce(env.DB, at2 + 12 * 3600, () => {}, { analysisAt: at2, bucket: env.PUBLIC }),
    ).toMatchObject({ status: "protocol_failure", unverified_hashes: [MODEL], n: 0 });
    const main = await putModel("lightgbm", "main-3");
    await useModel(batch, main);
    expect(await run()).toMatchObject({ status: "not_evaluable", primary_sample: { n: 2 }, hashes: [main] });
  });

  it("verifies hashes named only by a protocol / model memo; a model.json uploaded after the deadline fails", async () => {
    const wall = Math.floor(Date.now() / 1000);
    const at = wall - 13 * 3600; // deadline = at + 12 h, before the upload below
    const hash = await putModel("lightgbm", "memo-only");
    await env.DB.prepare(
      `INSERT INTO batches (batch_id, kind, created_at, n, merkle_root, model_hash, memo, status, tx_sig, slot,
         block_time) VALUES ('model-memo-only', 'model', ?, 0, NULL, ?, 'RA1|model|x', 'confirmed', 'sig', 1, ?)`,
    )
      .bind(at - 200, hash, at - 100)
      .run();
    // Before the deadline the upload time is not checked: verified, no records → not evaluable.
    const early = await runConfirmatoryOnce(env.DB, at + 3600, () => {}, { analysisAt: at, bucket: env.PUBLIC });
    expect(early?.status).toBe("not_evaluable");
    // Past the deadline (another analysis time, same memo): uploaded after the deadline → protocol failure.
    const at2 = at + 1;
    const late = await runConfirmatoryOnce(env.DB, wall + 3600, () => {}, { analysisAt: at2, bucket: env.PUBLIC });
    expect(late).toMatchObject({ status: "protocol_failure", unverified_hashes: [hash] });
    // A memo-named hash with no model.json at all blocks the run before the deadline.
    await env.DB.prepare(
      `INSERT INTO batches (batch_id, kind, created_at, n, merkle_root, model_hash, memo, status, tx_sig, slot,
         block_time) VALUES ('model-missing', 'model', ?, 0, NULL, ?, 'RA1|model|y', 'confirmed', 'sig', 1, ?)`,
    )
      .bind(at - 200, "9".repeat(64), at - 50)
      .run();
    await expect(
      runConfirmatoryOnce(env.DB, at + 3600, () => {}, { analysisAt: at + 2, bucket: env.PUBLIC }),
    ).rejects.toThrow(ModelKindUnknown);
  });

  it("counts resolved eligible rows without a committed p_a as dropped (24 h fallback rows here)", async () => {
    const main = await putModel("lightgbm", "main-4");
    const batch = "c-2026-12-03T13:45Z-cccccccc";
    await seedCommitted(batch, [29, 30]);
    await useModel(batch, main);
    const id = predictionId(batch, pool(29), 24);
    const rec = await env.DB.prepare("SELECT record_jcs FROM predictions WHERE id = ?")
      .bind(id)
      .first<{ record_jcs: string }>();
    const noPa = { ...JSON.parse(rec?.record_jcs ?? "{}"), p_a: null };
    await env.DB.prepare("UPDATE predictions SET record_jcs = ? WHERE id = ?").bind(canonicalize(noPa), id).run();
    await resolveBatch("r-conf4", "confirmed", AT - 50);
    await outcome(batch, 29, "dead", AT - 10, "r-conf4", 24);
    await outcome(batch, 30, "alive", AT - 10, "r-conf4", 24);
    const r = await runConfirmatoryOnce(env.DB, AT + 3600, () => {}, { analysisAt: AT + 3, bucket: env.PUBLIC });
    expect(r).toMatchObject({ head: 24, fallback_used: true, n: 1, dropped_no_pa: 1, resolve_batches: ["r-conf4"] });
  });

  it("excludes a hash whose head is baseline_a and flags a rates hash committed after a non-rates hash", async () => {
    const main = await putModel("lightgbm", "main-5", [24, 168]); // 24 h head publishes baseline A itself
    const rates = await putModel("rates", "m0-late");
    const early = "c-2026-12-03T14:00Z-cccccccc";
    const late = "c-2026-12-03T14:15Z-cccccccc";
    await seedCommitted(early, [31]);
    await useModel(early, main);
    await seedCommitted(late, [32], S + 900);
    await useModel(late, rates);
    await resolveBatch("r-conf5", "confirmed", AT - 50);
    await outcome(early, 31, "dead", AT - 10, "r-conf5", 24);
    const r = await runConfirmatoryOnce(env.DB, AT + 3600, () => {}, { analysisAt: AT + 4, bucket: env.PUBLIC });
    expect(r).toMatchObject({
      head: 24,
      n: 0,
      hashes: [],
      baseline_a_head_hashes: [main],
      rates_hashes: [rates],
    });
    expect(r?.order_violations).toContainEqual({
      model_hash: rates,
      rule: "rates_after_non_rates",
      h: null,
      first_at: S + 900,
    });
  });
});

describe("RA1|model commit guard (protocol §5, §7 no-revert)", () => {
  async function putModel(kind: "rates" | "lightgbm", tag: string, baselineAHeads: number[] = [168]): Promise<string> {
    const head = (h: number) => ({ kind: baselineAHeads.includes(h) ? "baseline_a" : "lightgbm" });
    const body: Record<string, unknown> =
      kind === "rates" ? { kind, tag } : { kind, tag, heads: { "24": head(24), "72": head(72), "168": head(168) } };
    const hash = await computeModelHash(body);
    await env.PUBLIC.put(`public/models/${hash}.json`, JSON.stringify({ ...body, model_hash: hash }));
    return hash;
  }
  const NOW = S + 86400;

  it("requires the predecessor to be the active hash (M0.1 only while M0 is active)", async () => {
    const m0 = await putModel("rates", "g-m0");
    const m01 = await putModel("rates", "g-m01");
    const other = await putModel("rates", "g-other");
    const e = { DB: env.DB, PUBLIC: env.PUBLIC, MODEL_HASH: m0 };
    expect(await modelCommitRefusal(e, { modelHash: m01, prevModelHash: m0, now: NOW })).toBeNull();
    expect(await modelCommitRefusal(e, { modelHash: m01, prevModelHash: other, now: NOW })).toMatch(
      /is not the active hash/,
    );
    expect(
      await modelCommitRefusal({ DB: env.DB, PUBLIC: env.PUBLIC }, { modelHash: m01, prevModelHash: m0, now: NOW }),
    ).toMatch(/MODEL_HASH is not set/);
  });

  it("refuses forks: a model memo in flight, or a second replacement of the same predecessor, at any time", async () => {
    const m0 = await putModel("rates", "f-m0");
    const m01 = await putModel("rates", "f-m01");
    const alt = await putModel("rates", "f-alt");
    const e = { DB: env.DB, PUBLIC: env.PUBLIC, MODEL_HASH: m0 };
    const putBatch = (hash: string, status: string) =>
      env.DB.prepare(
        `INSERT INTO batches (batch_id, kind, created_at, n, merkle_root, model_hash, memo, status)
         VALUES (?, 'model', ?, 0, NULL, ?, ?, ?)`,
      )
        .bind(`model-${hash.slice(0, 12)}`, NOW - 60, hash, modelMemo(hash, m0), status)
        .run();
    await putBatch(m01, "sent");
    const after = { analysisAt: NOW - 1 }; // past the analysis time the fork checks still hold
    expect(await modelCommitRefusal(e, { modelHash: alt, prevModelHash: m0, now: NOW, ...after })).toMatch(
      /not yet confirmed/,
    );
    // Resuming the same hash's own memo is not a fork.
    expect(await modelCommitRefusal(e, { modelHash: m01, prevModelHash: m0, now: NOW })).toBeNull();
    await env.DB.prepare("UPDATE batches SET status = 'confirmed' WHERE batch_id = ?")
      .bind(`model-${m01.slice(0, 12)}`)
      .run();
    expect(await modelCommitRefusal(e, { modelHash: alt, prevModelHash: m0, now: NOW, ...after })).toMatch(
      /already replaced by/,
    );
    await env.DB.prepare("UPDATE batches SET status = 'failed' WHERE batch_id = ?")
      .bind(`model-${m01.slice(0, 12)}`)
      .run();
    expect(await modelCommitRefusal(e, { modelHash: alt, prevModelHash: m0, now: NOW })).toBeNull();
  });

  it("refuses a rates model or a baseline_a head after a trained commit, and unverified models", async () => {
    const main = await putModel("lightgbm", "g-main", [168]);
    const rates = await putModel("rates", "g-m0");
    const a72 = await putModel("lightgbm", "g-a72", [72, 168]);
    const main2 = await putModel("lightgbm", "g-main2", []);
    await seedCommitted("c-2026-12-03T15:00Z-cccccccc", [40]);
    await env.DB.prepare("UPDATE predictions SET model_hash = ? WHERE batch_id = ?")
      .bind(main, "c-2026-12-03T15:00Z-cccccccc")
      .run();
    const e = { DB: env.DB, PUBLIC: env.PUBLIC, MODEL_HASH: main };
    expect(await modelCommitRefusal(e, { modelHash: rates, prevModelHash: main, now: NOW })).toMatch(
      /rates_after_non_rates/,
    );
    expect(await modelCommitRefusal(e, { modelHash: a72, prevModelHash: main, now: NOW })).toMatch(
      /baseline_a_head_after_trained \(72 h\)/,
    );
    expect(await modelCommitRefusal(e, { modelHash: main2, prevModelHash: main, now: NOW })).toBeNull();
    expect(await modelCommitRefusal(e, { modelHash: "a".repeat(64), prevModelHash: main, now: NOW })).toMatch(
      /does not verify/,
    );
    // After the analysis time the no-revert rule no longer binds.
    expect(
      await modelCommitRefusal(e, { modelHash: rates, prevModelHash: main, now: NOW, analysisAt: NOW - 1 }),
    ).toBeNull();
  });
});
