/**
 * Deterministic generator of the synthetic fixture pack (`fixtures/web/pack.json`). Not used at runtime:
 * `pnpm fixtures:web` writes the pack and a unit test checks the committed pack is up to date.
 *
 * The world: two frozen baseline-A (`rates`) models (M0, then M0.1 from 6 Dec 16:00 UTC), commit batches every
 * 2 h, outcomes for every head whose window has closed by `now`, resolve batches per (head, UTC day), and the
 * metrics snapshot computed with core's protocol P1 §7 functions. Every number is synthetic.
 */
import {
  BOOTSTRAP_RESAMPLES,
  BOOTSTRAP_SEED,
  brierScore,
  buildBatch,
  buildOutcomeRecord,
  buildPredictionRecords,
  canonicalize,
  commitBatchesHash,
  computeModelHash,
  type Estimate,
  expectedCalibrationError,
  FEATURE_VERSION,
  HEADS_H,
  type HeadH,
  type HeadInput,
  LABEL_VERSION,
  logLoss,
  type MetricsCell,
  type MetricsSnapshot,
  MODEL_FORMAT,
  Model,
  mulberry32,
  type OutcomeRecord,
  type PredictionRecord,
  poolBootstrap,
  predictHead,
  reliabilityBins,
  resolveBatchBrier,
  rocAuc,
  roundDp,
  roundSig,
  type ScoredRow,
  sha256Hex,
  type ValidationEntry,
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

function estimate(value: number, ci: { lo: number; hi: number } | null): Estimate {
  const r = (x: number) => (Number.isFinite(x) ? roundDp(x) : null);
  return { value: roundDp(value), lo: ci ? r(ci.lo) : null, hi: ci ? r(ci.hi) : null };
}

type CellRow = ScoredRow & { pA: number | null; unresolvable: boolean };

function metricsCell(h: HeadH, modelHash: string | null, all: readonly CellRow[]): MetricsCell | null {
  const rows = all.filter((r) => !r.unresolvable);
  if (rows.length === 0) return null;
  const boot = { resamples: BOOTSTRAP_RESAMPLES, seed: BOOTSTRAP_SEED };
  const auc = rocAuc(rows);
  const unres = all.filter((r) => r.unresolvable);
  const withA = rows.filter((r): r is CellRow & { pA: number } => r.pA !== null);
  const brierA = (rs: readonly (CellRow & { pA: number })[]) => brierScore(rs.map((r) => ({ p: r.pA, y: r.y })));
  const delta = (rs: readonly (CellRow & { pA: number })[]) => brierScore(rs) - brierA(rs);
  return {
    h,
    model_hash: modelHash,
    n: rows.length,
    pools: new Set(rows.map((r) => r.pool)).size,
    deaths: rows.filter((r) => r.y === 1).length,
    survivals: rows.filter((r) => r.y === 0).length,
    unresolvable: unres.length,
    brier: estimate(brierScore(rows), poolBootstrap(rows, brierScore, boot)),
    log_loss: roundDp(logLoss(rows)),
    auc: Number.isFinite(auc) ? estimate(auc, poolBootstrap(rows, rocAuc, boot)) : null,
    ece: estimate(
      expectedCalibrationError(rows),
      poolBootstrap(rows, (rs) => expectedCalibrationError(rs), boot),
    ),
    reliability: reliabilityBins(rows, boot).map((b) => ({
      n: b.n,
      mean_p: roundDp(b.mean_p),
      mean_y: roundDp(b.mean_y),
      lo: Number.isFinite(b.lo) ? roundDp(b.lo) : null,
      hi: Number.isFinite(b.hi) ? roundDp(b.hi) : null,
    })),
    brier_bounds: {
      unresolvable_dead: roundDp(brierScore([...rows, ...unres.map((r) => ({ ...r, y: 1 as const }))])),
      unresolvable_alive: roundDp(brierScore([...rows, ...unres.map((r) => ({ ...r, y: 0 as const }))])),
    },
    baseline_a:
      withA.length === 0
        ? null
        : {
            n: withA.length,
            brier: estimate(brierA(withA), poolBootstrap(withA, brierA, boot)),
            delta_brier: estimate(delta(withA), poolBootstrap(withA, delta, boot)),
          },
  };
}

export async function buildWebFixtures(): Promise<FixturePack> {
  const rand = mulberry32(20261208);
  const randBytes = (n: number) => Uint8Array.from({ length: n }, () => Math.floor(rand() * 256));
  const committer = base58(randBytes(32));
  const sig = () => base58(randBytes(64));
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
    files[batchFileKey(batchId)] = new TextDecoder().decode(built.jsonl);
    files[manifestKey(batchId)] = manifestJson(row, committer);
  }

  // ---------- metrics snapshot (protocol P1 §7–§8) ----------
  const cells: MetricsCell[] = [];
  for (const h of HEADS_H) {
    const rows: (CellRow & { model: string })[] = resolved
      .filter((x) => x.outcome.h === h)
      .map((x) => ({
        id: x.outcome.prediction_id,
        pool: x.point.pool,
        p: x.point.record.p_death,
        pA: x.point.record.p_a,
        y: x.outcome.status === "dead" ? 1 : 0,
        unresolvable: x.outcome.status === "unresolvable",
        model: x.point.record.model,
      }));
    for (const hash of [m0Hash, m01Hash]) {
      const c = metricsCell(
        h,
        hash,
        rows.filter((r) => r.model === hash),
      );
      if (c) cells.push(c);
    }
    const pooled = metricsCell(h, null, rows);
    if (pooled) cells.push(pooled);
  }
  const validation: ValidationEntry[] = HEADS_H.map((h) => ({
    h,
    model_hash: null,
    status: "not_yet_evaluable",
    pools: 0,
    n: 0,
    brier: null,
    note: "No trained model has a validation fold yet (protocol P1 §6).",
  }));
  const snapshot: MetricsSnapshot = {
    v: 1,
    protocol: "P1",
    computed_at: NOW - 1800,
    analysis: "interim",
    bootstrap: { resamples: BOOTSTRAP_RESAMPLES, seed: BOOTSTRAP_SEED, unit: "pool" },
    cells,
    validation,
  };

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
    metrics_snapshots: [{ computed_at: snapshot.computed_at, json: canonicalize(snapshot) }],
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
