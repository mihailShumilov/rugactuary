/**
 * Deterministic generator of the synthetic fixture pack (`fixtures/web/pack.json`). Not used at runtime:
 * `pnpm fixtures:web` writes the pack and a unit test checks the committed pack is up to date.
 *
 * The world: two frozen baseline-A (`rates`) models (M0, then M0.1 from 6 Dec 16:00 UTC), commit batches every
 * 2 h, outcomes for every head whose window has closed by `now`, resolve batches per (head, UTC day), and the
 * metrics snapshot built by core's `buildMetricsSnapshot` (the resolver's own builder). Every number is synthetic.
 */
import {
  buildBatch,
  buildMetricsSnapshot,
  buildOutcomeRecord,
  buildPredictionRecords,
  commitBatchesHash,
  computeModelHash,
  FEATURE_VERSION,
  HEADS_H,
  type HeadH,
  type HeadInput,
  LABEL_VERSION,
  MODEL_FORMAT,
  Model,
  mulberry32,
  type OutcomeRecord,
  type PredictionRecord,
  predictHead,
  resolveBatchBrier,
  roundDp,
  roundSig,
  type SnapshotRecord,
  sha256Hex,
} from "@rug-actuary/core";
import { commitMemo, modelMemo, protocolMemo, resolveMemo } from "@rug-actuary/solana";
import type { FixturePack } from "./fixture-pack";
import { type BatchRow, batchFileKey, manifestKey } from "./source";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function base58(bytes: Uint8Array): string {
  const digits: number[] = [0];
  for (const byte of bytes) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) {
      carry += (digits[i] as number) << 8;
      digits[i] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  let out = "";
  for (const b of bytes) {
    if (b !== 0) break;
    out += "1";
  }
  for (let i = digits.length - 1; i >= 0; i--) out += B58[digits[i] as number];
  return out;
}

const DEXES = ["pumpswap", "meteora-damm-v2"] as const;
const OFFSETS = [1, 6, 24, 72] as const;
const HEAD_BASE: Record<HeadH, number> = { 24: 0.32, 72: 0.45, 168: 0.55 };
const DEX_MULT: Record<(typeof DEXES)[number], number> = { pumpswap: 1.1, "meteora-damm-v2": 0.8 };
const OFFSET_MULT: Record<(typeof OFFSETS)[number], number> = { 1: 1.25, 6: 1.05, 24: 0.85, 72: 0.7 };

const ts = (iso: string) => Date.parse(iso) / 1000;
const NOW = ts("2026-12-08T00:00:00Z");
const M0_START = ts("2026-12-03T10:15:00Z");
const M01_START = ts("2026-12-06T16:15:00Z");
const M0_BATCHES = 28;
const M01_BATCHES = 4;
const POINTS_PER_BATCH = 8;
const CYCLE_S = 2 * 3600;

const cycleId = (t: number) => `c-${new Date(t * 1000).toISOString().slice(0, 16)}Z`;

async function buildModel(name: string, scale: number, prev: string | null): Promise<Record<string, unknown>> {
  const rates: Record<string, { p: number; n: number }> = {};
  for (const h of HEADS_H) {
    rates[String(h)] = { p: roundDp(HEAD_BASE[h] * scale), n: 240 };
    for (const dex of DEXES) {
      rates[`${h}|${dex}`] = { p: roundDp(HEAD_BASE[h] * scale * DEX_MULT[dex]), n: 120 };
      for (const o of OFFSETS) {
        rates[`${h}|${dex}|${o}`] = {
          p: roundDp(Math.min(0.95, HEAD_BASE[h] * scale * DEX_MULT[dex] * OFFSET_MULT[o])),
          n: 30 + o,
        };
      }
    }
  }
  const model: Record<string, unknown> = {
    format: MODEL_FORMAT,
    kind: "rates",
    feature_version: FEATURE_VERSION,
    label_version: LABEL_VERSION,
    features: [],
    lgd: { by_cohort: { "pumpswap|SOL": 0.94, "meteora-damm-v2|SOL": 0.9 }, default: 0.92 },
    survivor_loss: { by_cohort: {}, default: 0.15 },
    rates,
    card: {
      name,
      synthetic: true,
      description: "Synthetic fixture model for the offline demo. Not trained on real data.",
      baseline: "A (rates per head × DEX × offset bucket, protocol P1 §5–§6)",
      previous_model_hash: prev,
    },
  };
  model.model_hash = await computeModelHash(model);
  return model;
}

type Point = { pool: string; record: PredictionRecord; pTrue: number };

export async function buildWebFixtures(): Promise<FixturePack> {
  const rand = mulberry32(20261208);
  const randBytes = (n: number) => Uint8Array.from({ length: n }, () => Math.floor(rand() * 256));
  const committer = base58(randBytes(32));
  // Obviously fake: valid base58 (so the API schema accepts it) but spelled out, and never a real transaction.
  const SIG_PREFIX = "FixtureSyntheticNotATransaction";
  let sigN = 0;
  const sig = () => {
    sigN += 1;
    randBytes(64); // keeps the generator's random stream (and so every other fixture value) unchanged
    return `${SIG_PREFIX}${base58(Uint8Array.of(sigN)).padStart(64 - SIG_PREFIX.length, "1")}`;
  };
  let slot = 380_000_000;

  const m0 = await buildModel("M0 (fixture)", 1, null);
  const m01 = await buildModel("M0.1 (fixture)", 1.08, m0.model_hash as string);
  const m0Hash = m0.model_hash as string;
  const m01Hash = m01.model_hash as string;
  const protocolHash = await sha256Hex("rug-actuary synthetic fixture protocol P1");

  const batches: BatchRow[] = [];
  const files: Record<string, string> = {};
  const skipped: FixturePack["skipped_predictions"] = [];
  const confirmed = (row: Omit<BatchRow, "tx_sig" | "slot" | "block_time" | "status">, blockTime: number) => {
    slot += 9_000;
    const full: BatchRow = { ...row, tx_sig: sig(), slot, block_time: blockTime, status: "confirmed" };
    batches.push(full);
    return full;
  };

  confirmed(
    {
      batch_id: "protocol-P1",
      kind: "protocol",
      created_at: M0_START - 3600,
      n: 0,
      merkle_root: null,
      protocol_hash: protocolHash,
      model_hash: m0Hash,
      memo: protocolMemo(protocolHash, m0Hash),
      public_url: null,
    },
    M0_START - 3540,
  );

  const points: (Point & { blockTime: number })[] = [];
  const models = [
    { hash: m0Hash, model: Model.parse(m0), start: M0_START, count: M0_BATCHES },
    { hash: m01Hash, model: Model.parse(m01), start: M01_START, count: M01_BATCHES },
  ];
  for (const m of models) {
    if (m.hash === m01Hash) {
      confirmed(
        {
          batch_id: `model-${m01Hash.slice(0, 12)}`,
          kind: "model",
          created_at: m.start - 1800,
          n: 0,
          merkle_root: null,
          protocol_hash: null,
          model_hash: m01Hash,
          memo: modelMemo(m01Hash, m0Hash),
          public_url: null,
        },
        m.start - 1740,
      );
    }
    for (let b = 0; b < m.count; b++) {
      const cycle = m.start + b * CYCLE_S;
      const batchId = cycleId(cycle);
      const blockTime = cycle + 150 + Math.floor(rand() * 60);
      const batchPoints: Point[] = [];
      const extraLate = b % 7 === 3 ? 1 : 0;
      for (let i = 0; i < POINTS_PER_BATCH + extraLate; i++) {
        const pool = base58(randBytes(32));
        const dex = DEXES[Math.floor(rand() * DEXES.length)] as (typeof DEXES)[number];
        const quote = rand() < 0.85 ? "SOL" : "USDC";
        const offsetH = OFFSETS[Math.floor(rand() * OFFSETS.length)] as (typeof OFFSETS)[number];
        const t0 = cycle - Math.floor(rand() * 300);
        const latent = rand();
        const heads = {} as Record<HeadH, HeadInput>;
        for (const h of HEADS_H) {
          const p = predictHead(m.model, { h, dex, quote, offsetH, features: [] });
          heads[h] = { pDeath: p.p, pA: p.pA, pB: p.pB, lgd: p.lgd, elFrac: p.elFrac };
        }
        const records = buildPredictionRecords(
          {
            batch: batchId,
            pool,
            mint: base58(randBytes(32)),
            dex,
            quote,
            t0,
            offsetH,
            model: m.hash,
            fv: FEATURE_VERSION,
            lv: LABEL_VERSION,
            featuresSha256: await sha256Hex(`fixture-features:${pool}:${t0}`),
            gtScoreT0: Math.round(200 + rand() * 600) / 10,
            priceT0: 1e-6 + rand() * 2e-4,
            reserveT0: 25_000 + rand() * 90_000,
          },
          heads,
        );
        if (i === POINTS_PER_BATCH) {
          for (const record of records) skipped.push({ record, skip_reason: "commit_late" });
          continue;
        }
        for (const record of records) {
          const pTrue = Math.min(0.97, record.p_death * (0.45 + 1.1 * latent));
          batchPoints.push({ pool, record, pTrue });
        }
      }
      const built = await buildBatch(batchPoints.map((p) => p.record));
      const row = confirmed(
        {
          batch_id: batchId,
          kind: "commit",
          created_at: cycle + 60,
          n: built.n,
          merkle_root: built.root,
          protocol_hash: protocolHash,
          model_hash: m.hash,
          memo: commitMemo({ batchId, root: built.root, n: built.n, modelHash: m.hash, protocolSha256: protocolHash }),
          public_url: null,
        },
        blockTime,
      );
      files[batchFileKey(batchId)] = new TextDecoder().decode(built.jsonl);
      files[manifestKey(batchId)] = manifestJson(row, committer);
      for (const p of batchPoints) points.push({ ...p, blockTime });
    }
  }

  // ---------- outcomes and resolve batches ----------
  const DEATH_REASONS = ["inactive", "inactive", "inactive", "price", "price", "reserve", "delisted"] as const;
  type Resolved = { point: Point; outcome: OutcomeRecord; resolvedAt: number };
  const resolved: Resolved[] = [];
  for (const point of points) {
    const r = point.record;
    const e = Math.floor((point.blockTime + r.h * 3600) / 3600) * 3600;
    const resolvedAt = e + 3600;
    if (resolvedAt + 600 > NOW) continue;
    const u = rand();
    const status = u < 0.03 ? "unresolvable" : rand() < point.pTrue ? "dead" : "alive";
    const f = status === "dead" ? roundDp(0.01 + rand() * 0.05) : roundDp(0.4 + rand() * 1.6);
    const deathReason = DEATH_REASONS[Math.floor(rand() * DEATH_REASONS.length)] as (typeof DEATH_REASONS)[number];
    const outcome = buildOutcomeRecord({
      predictionId: `${r.batch}:${r.pool}:${r.h}`,
      status,
      reason: status === "unresolvable" ? "ohlcv" : null,
      deathTime: status === "dead" ? e - Math.floor(rand() * r.h * 1800) : null,
      deathReason: status === "dead" ? deathReason : null,
      endPrice: status === "unresolvable" ? null : roundSig(r.price_t0 * f),
      endPriceRatio: status === "unresolvable" ? null : f,
      endReserveUsd: status === "unresolvable" ? null : roundDp(r.reserve_t0 * (status === "dead" ? 0.05 : 0.9)),
      tailVolumeUsd: status === "unresolvable" ? null : roundDp(rand() * (status === "dead" ? 80 : 20_000)),
      reserveObservedAt: status === "unresolvable" ? null : e + 600,
    });
    resolved.push({ point, outcome, resolvedAt });
  }
  const groups = new Map<string, Resolved[]>();
  for (const x of resolved) {
    const key = `r-${new Date(x.resolvedAt * 1000).toISOString().slice(0, 10)}-h${x.outcome.h}`;
    const g = groups.get(key);
    if (g) g.push(x);
    else groups.set(key, [x]);
  }
  /** prediction_id → block_time of its confirmed resolve batch (outcomes count as resolved from then on). */
  const confirmedAt = new Map<string, number>();
  for (const [batchId, group] of [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const outcomes = group.map((x) => x.outcome);
    const built = await buildBatch(outcomes);
    const pMap = new Map(group.map((x) => [x.outcome.prediction_id, x.point.record.p_death]));
    const { brier } = resolveBatchBrier(outcomes, pMap);
    const forHash = await commitBatchesHash(group.map((x) => x.point.record.batch));
    const createdAt = Math.max(...group.map((x) => x.resolvedAt)) + 300;
    const row = confirmed(
      {
        batch_id: batchId,
        kind: "resolve",
        created_at: createdAt,
        n: built.n,
        merkle_root: built.root,
        protocol_hash: null,
        model_hash: null,
        memo: resolveMemo({ batchId, root: built.root, n: built.n, brier, forHash }),
        public_url: null,
      },
      createdAt + 90,
    );
    for (const x of group) confirmedAt.set(x.outcome.prediction_id, createdAt + 90);
    files[batchFileKey(batchId)] = new TextDecoder().decode(built.jsonl);
    files[manifestKey(batchId)] = manifestJson(row, committer);
  }

  // ---------- metrics snapshots: the resolver's own builder over the same records (protocol P1 §7–§8) ----------
  // The nightly run of 7 Dec 03:40 UTC (with CIs) and a later hourly one (point metrics, fresher counts), each seeing
  // only outcomes whose resolve batch was confirmed by then. Both fixture models are `rates` (baseline A) models.
  const outcomeOf = new Map(resolved.map((x) => [x.outcome.prediction_id, x.outcome]));
  const recordsAt = (t: number): SnapshotRecord[] =>
    points.map((pt) => {
      const r = pt.record;
      const id = `${r.batch}:${r.pool}:${r.h}`;
      const o = (confirmedAt.get(id) ?? Number.POSITIVE_INFINITY) <= t ? outcomeOf.get(id) : undefined;
      return {
        h: r.h,
        model_hash: r.model,
        block_time: pt.blockTime,
        ev: o
          ? {
              id: o.prediction_id,
              pool: pt.pool,
              commitDay: new Date(pt.blockTime * 1000).toISOString().slice(0, 10),
              p: r.p_death,
              pA: r.p_a,
              pB: r.p_b,
              status: o.status,
              reason: o.reason,
              deathReason: o.death_reason,
            }
          : null,
      };
    });
  const skipCounts = new Map<string, { h: number; model_hash: string; reason: string; n: number }>();
  for (const k of skipped) {
    const key = `${k.record.h}:${k.record.model}:${k.skip_reason}`;
    const c = skipCounts.get(key) ?? { h: k.record.h, model_hash: k.record.model, reason: k.skip_reason, n: 0 };
    c.n++;
    skipCounts.set(key, c);
  }
  const ratesHashes = new Set([m0Hash, m01Hash]);
  const skips = [...skipCounts.values()];
  const NIGHTLY_AT = NOW - 86_400 + 3 * 3600 + 40 * 60;
  const HOURLY_AT = NOW - 3600 + 7 * 60;
  const snapshots = [
    buildMetricsSnapshot(recordsAt(NIGHTLY_AT), skips, NIGHTLY_AT, { bootstrap: true, ratesHashes }),
    buildMetricsSnapshot(recordsAt(HOURLY_AT), skips, HOURLY_AT, { bootstrap: false, ratesHashes }),
  ];

  batches.sort((a, b) => a.created_at - b.created_at || (a.batch_id < b.batch_id ? -1 : 1));
  const lateDecisionPoints = skipped.length / HEADS_H.length;
  return {
    v: 1,
    note: "Synthetic fixture data for the offline demo (MODE=fixtures). Not real forecasts; transactions are not on-chain.",
    now: NOW,
    committer,
    models: { [m0Hash]: m0, [m01Hash]: m01 },
    batches,
    files,
    skipped_predictions: skipped,
    decision_point_skips: [
      { reason: "commit_late", n: lateDecisionPoints },
      { reason: "late", n: 6 },
      { reason: "snapshot_error", n: 2 },
      { reason: "budget:trades_cap", n: 3 },
      { reason: "scope:reserve_below_min", n: 41 },
      { reason: "scope:activity_below_min", n: 27 },
    ],
    decision_point_status: [
      { status: "done", n: points.length / HEADS_H.length },
      { status: "skipped", n: lateDecisionPoints + 6 + 2 + 3 + 41 + 27 },
      { status: "pending", n: 14 },
      { status: "queued", n: 2 },
    ],
    metrics_snapshots: snapshots.map((x) => ({ computed_at: x.computed_at, json: JSON.stringify(x) })),
    confirmatory_results: [],
    gate_usage_snapshots: [],
  };
}

function manifestJson(row: BatchRow, committer: string): string {
  return JSON.stringify({
    batch_id: row.batch_id,
    kind: row.kind,
    memo: row.memo,
    merkle_root: row.merkle_root,
    n: row.n,
    tx_sig: row.tx_sig,
    slot: row.slot,
    block_time: row.block_time,
    committer,
    public_url: row.public_url,
  });
}
