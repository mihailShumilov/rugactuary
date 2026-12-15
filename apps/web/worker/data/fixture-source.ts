/**
 * DataSource over the committed fixture pack (MODE=fixtures). Mirrors the D1 queries in memory; a unit test
 * seeds SQLite with the same rows and checks both implementations agree.
 */
import { canonicalize, compareUtf8, OutcomeRecord, type PredictionRecord, parseBatchJsonl } from "@rug-actuary/core";
import { FixturePack } from "./fixture-pack";
import {
  type BatchRow,
  batchFileKey,
  type DataSource,
  type MarketRow,
  modelKey,
  type OutcomeCountRow,
  type PoolPredictionRow,
  type PredictionCountRow,
  type ResolvedPoolsRow,
} from "./source";

/** Table-shaped view of the pack (what D1 would hold). */
export type FixtureTables = {
  pack: FixturePack;
  batches: BatchRow[];
  predictions: Array<{ record: PredictionRecord; status: "committed" | "skipped"; skip_reason: string | null }>;
  outcomes: Array<{ record: OutcomeRecord; resolve_batch_id: string }>;
};

export function fixtureTables(pack: FixturePack): FixtureTables {
  const predictions: FixtureTables["predictions"] = [];
  const outcomes: FixtureTables["outcomes"] = [];
  for (const b of pack.batches) {
    if (b.kind !== "commit" && b.kind !== "resolve") continue;
    const text = pack.files[batchFileKey(b.batch_id)];
    if (text === undefined) continue;
    for (const r of parseBatchJsonl(text)) {
      if (r.kind === "prediction") predictions.push({ record: r, status: "committed", skip_reason: null });
      else outcomes.push({ record: OutcomeRecord.parse(r), resolve_batch_id: b.batch_id });
    }
  }
  for (const s of pack.skipped_predictions) {
    predictions.push({ record: s.record, status: "skipped", skip_reason: s.skip_reason });
  }
  return { pack, batches: pack.batches, predictions, outcomes };
}

let cached: Promise<FixtureTables> | null = null;

/** Lazily loads and validates fixtures/web/pack.json (bundled; only fetched in fixtures mode). */
export function loadFixtureTables(): Promise<FixtureTables> {
  cached ??= import("../../../../fixtures/web/pack.json").then((m) => fixtureTables(FixturePack.parse(m.default)));
  return cached;
}

const byNewest = (a: BatchRow, b: BatchRow) => b.created_at - a.created_at || compareUtf8(b.batch_id, a.batch_id);

function countBy<T>(items: readonly T[], key: (t: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const it of items) {
    const k = key(it);
    const g = m.get(k);
    if (g) g.push(it);
    else m.set(k, [it]);
  }
  return m;
}

export function fixtureSource(load: () => Promise<FixtureTables>): DataSource {
  const confirmedBatches = async () => (await load()).batches.filter((b) => b.status === "confirmed");
  const confirmedById = async () => new Map((await confirmedBatches()).map((b) => [b.batch_id, b]));

  /** Outcomes of committed predictions that sit in a confirmed resolve batch, joined to their prediction. */
  async function joinedOutcomes() {
    const t = await load();
    const byId = await confirmedById();
    const preds = new Map(
      t.predictions
        .filter((p) => p.status === "committed")
        .map((p) => [`${p.record.batch}:${p.record.pool}:${p.record.h}`, p.record]),
    );
    return t.outcomes.flatMap((o) => {
      const p = preds.get(o.record.prediction_id);
      return p && byId.has(o.resolve_batch_id) ? [{ o: o.record, p }] : [];
    });
  }

  return {
    async listBatches({ kind, limit, after }) {
      return (await confirmedBatches())
        .filter((b) => kind === null || b.kind === kind)
        .filter(
          (b) =>
            after === null ||
            b.created_at < after.created_at ||
            (b.created_at === after.created_at && compareUtf8(b.batch_id, after.batch_id) < 0),
        )
        .sort(byNewest)
        .slice(0, limit);
    },

    async getBatch(batchId) {
      return (await confirmedById()).get(batchId) ?? null;
    },

    async batchTotals() {
      return [...countBy(await confirmedBatches(), (b) => b.kind)].map(([kind, rows]) => ({
        kind,
        batches: rows.length,
        records: rows.reduce((s, b) => s + b.n, 0),
      }));
    },

    async getPublicFile(key) {
      const body = (await load()).pack.files[key];
      return body === undefined ? null : { body, etag: null };
    },

    async marketRows({ state, h, minOffsetH, maxP, limit, after }) {
      const t = await load();
      const byId = await confirmedById();
      const outcomeOf = new Map(t.outcomes.map((o) => [o.record.prediction_id, o]));
      const rows: Array<MarketRow & { t0: number }> = [];
      for (const p of t.predictions) {
        const cb = byId.get(p.record.batch);
        if (p.status !== "committed" || !cb) continue;
        if (h !== null && p.record.h !== h) continue;
        if (minOffsetH !== null && p.record.offset_h < minOffsetH) continue;
        if (maxP !== null && p.record.p_death > maxP) continue;
        const id = `${p.record.batch}:${p.record.pool}:${p.record.h}`;
        const o = outcomeOf.get(id);
        const rb = o ? byId.get(o.resolve_batch_id) : undefined;
        if ((state === "resolved") !== (rb !== undefined)) continue;
        if (after && !(p.record.t0 < after.t0 || (p.record.t0 === after.t0 && compareUtf8(id, after.id) > 0))) continue;
        rows.push({
          t0: p.record.t0,
          id,
          record_jcs: canonicalize(p.record),
          commit_tx: cb.tx_sig,
          commit_time: cb.block_time,
          outcome_status: o && rb ? o.record.status : null,
          died: o && rb && o.record.died !== null ? (o.record.died ? 1 : 0) : null,
          death_time: o && rb ? o.record.death_time : null,
          death_reason: o && rb ? o.record.death_reason : null,
          resolve_batch_id: rb ? rb.batch_id : null,
          resolve_tx: rb ? rb.tx_sig : null,
          resolve_time: rb ? rb.block_time : null,
        });
      }
      rows.sort((a, b) => b.t0 - a.t0 || compareUtf8(a.id, b.id));
      return rows.slice(0, limit).map(({ t0: _t0, ...r }) => r);
    },

    async predictionsForPool(pool) {
      const t = await load();
      const byId = await confirmedById();
      const rows: PoolPredictionRow[] = [];
      for (const p of t.predictions) {
        const b = byId.get(p.record.batch);
        if (p.status !== "committed" || p.record.pool !== pool || !b) continue;
        rows.push({
          id: `${p.record.batch}:${p.record.pool}:${p.record.h}`,
          batch_id: p.record.batch,
          t0: p.record.t0,
          offset_h: p.record.offset_h,
          h: p.record.h,
          model_hash: p.record.model,
          p_death: p.record.p_death,
          record_jcs: canonicalize(p.record),
          tx_sig: b.tx_sig,
          block_time: b.block_time,
        });
      }
      return rows.sort((a, b) => b.t0 - a.t0 || a.h - b.h).slice(0, 200);
    },

    async predictionCounts() {
      const t = await load();
      const byId = await confirmedById();
      const groups = countBy(t.predictions, (p) =>
        JSON.stringify([p.record.h, p.record.model, p.status, p.skip_reason]),
      );
      return [...groups.values()].map((rows): PredictionCountRow => {
        const first = rows[0] as (typeof rows)[number];
        const times = rows.flatMap((r) => {
          const bt = byId.get(r.record.batch)?.block_time;
          return bt === undefined || bt === null ? [] : [bt];
        });
        return {
          h: first.record.h,
          model_hash: first.record.model,
          status: first.status,
          skip_reason: first.skip_reason,
          n: rows.length,
          first_at: times.length ? Math.min(...times) : null,
          last_at: times.length ? Math.max(...times) : null,
        };
      });
    },

    async outcomeCounts() {
      const groups = countBy(await joinedOutcomes(), (x) =>
        JSON.stringify([x.o.h, x.p.model, x.o.status, x.o.death_reason]),
      );
      return [...groups.values()].map((rows): OutcomeCountRow => {
        const { o, p } = rows[0] as (typeof rows)[number];
        return { h: o.h, model_hash: p.model, status: o.status, death_reason: o.death_reason, n: rows.length };
      });
    },

    async resolvedPools() {
      const rows = (await joinedOutcomes()).filter((x) => x.o.status !== "unresolvable");
      const out: ResolvedPoolsRow[] = [];
      for (const [k, g] of countBy(rows, (x) => JSON.stringify([x.o.h, x.p.model]))) {
        const [h] = JSON.parse(k) as [ResolvedPoolsRow["h"]];
        out.push({ h, model_hash: (g[0] as (typeof g)[number]).p.model, pools: new Set(g.map((x) => x.p.pool)).size });
      }
      for (const [, g] of countBy(rows, (x) => String(x.o.h))) {
        out.push({
          h: (g[0] as (typeof g)[number]).o.h,
          model_hash: null,
          pools: new Set(g.map((x) => x.p.pool)).size,
        });
      }
      return out;
    },

    async decisionPointSkips() {
      return (await load()).pack.decision_point_skips;
    },

    async decisionPointStatus() {
      return (await load()).pack.decision_point_status;
    },

    async latestSnapshot(kind) {
      const snaps = [...(await load()).pack.metrics_snapshots]
        .filter((s) => kind === undefined || (JSON.parse(s.json) as { kind?: string }).kind === kind)
        .sort((a, b) => b.computed_at - a.computed_at);
      return snaps[0] ?? null;
    },

    async confirmatoryResult(analysisAt) {
      return (await load()).pack.confirmatory_results.find((r) => r.analysis_at === analysisAt) ?? null;
    },

    async latestGateUsage() {
      const rows = [...(await load()).pack.gate_usage_snapshots].sort((a, b) => b.computed_at - a.computed_at);
      return rows[0] ?? null;
    },

    async getPublicText(key) {
      return (await load()).pack.files[key] ?? null;
    },

    // The fixture pack predates the nightly pipeline (ADR 012).
    async modelRuns() {
      return { builds: [], validations: [], activations: [] };
    },

    async activatedModelHash() {
      return null;
    },

    async getModelJson(hash) {
      const t = await load();
      const m = t.pack.models[hash];
      if (m !== undefined) return JSON.stringify(m);
      const file = t.pack.files[modelKey(hash)];
      return file ?? null;
    },
  };
}
