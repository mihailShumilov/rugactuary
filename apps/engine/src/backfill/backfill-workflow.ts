/**
 * Durable historical backfill (BUILD_SPEC §6.6 C, ADR 007). Started by `POST /admin/backfill`, which writes the
 * `backfill_runs` row (parameters, credit cap, per-offset reserve proxy, forward cutoff) first; the instance id is
 * the run id.
 *
 * Steps (full mode): one per (creation hour, DEX) slice (discovery and sampling), one per loss-probe hour and DEX,
 * then the run's pools in batches of POOLS_PER_STEP: a `page` step reads the next batch of addresses from D1 (a
 * small result) and a `pools` step processes it. label_only mode pages `featured` pools of any run instead. Every
 * step is idempotent through D1 state (`backfill_progress`, `backfill_pools.status`), so a retried step, a resumed
 * instance or a new run never duplicates rows; a retried step may re-spend credits for calls it already made, and
 * those are booked on the run cap too. The run stops at the first budget refusal (run cap, the gate's dayCapFrac
 * reservation, daily or hard cap), a 401, or a stop request; any uncaught error marks the run `failed`.
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { z } from "zod";
import { makeClient } from "../collector/cg";
import { redact } from "../committer/redact";
import { jsonLog } from "../committer/runtime";
import { runCappedGate } from "./budget";
import { type BackfillDeps, discoverSlice, probeSlice } from "./discover";
import { BackfillParams, offsetRules, POOLS_PER_STEP, type RunRow } from "./params";
import { processBackfillPool } from "./pool";

export const WorkflowPayload = z.strictObject({
  run_id: z.string().regex(/^bf-[A-Za-z0-9-]{1,60}$/),
  slices: z.array(z.number().int()).max(5_000),
  probes: z.array(z.strictObject({ t: z.number().int(), mode: z.enum(["forward", "baseline"]) })).max(48),
});
export type WorkflowPayload = z.infer<typeof WorkflowPayload>;

const STEP = { retries: { limit: 3, delay: "30 seconds", backoff: "exponential" }, timeout: "15 minutes" } as const;

export function backfillDeps(env: Env, runId: string, dayCapFrac: number, fetchImpl?: typeof fetch): BackfillDeps {
  const gate = runCappedGate(env.CG_GATE.get(env.CG_GATE.idFromName("global")), env.DB, runId);
  return {
    db: env.DB,
    raw: env.RAW,
    cg: makeClient({
      apiKey: env.COINGECKO_API_KEY ?? "",
      gate,
      raw: env.RAW,
      dayCapFrac,
      maxGateWaitMs: 60_000,
      ...(fetchImpl ? { fetchImpl } : {}),
    }),
    now: () => Math.floor(Date.now() / 1000),
    log: jsonLog,
  };
}

const errMessage = (e: unknown) => (e instanceof Error ? redact(e.message).slice(0, 200) : "unknown");

export async function finishRun(db: D1Database, runId: string, status: RunRow["status"], reason: string | null) {
  const summary = await runSummary(db, runId);
  await db
    .prepare(
      "UPDATE backfill_runs SET status = ?, reason = COALESCE(?, reason), summary_json = ?, updated_at = ? WHERE run_id = ? AND status IN ('running', 'stopping')",
    )
    .bind(status, reason === null ? null : redact(reason).slice(0, 200), JSON.stringify(summary), nowS(), runId)
    .run();
}

const nowS = () => Math.floor(Date.now() / 1000);

/** Counts for one run: its sampled pools (full) or the labels it wrote (label_only). */
export async function runSummary(db: D1Database, runId: string) {
  const run = await db
    .prepare("SELECT mode, created_at FROM backfill_runs WHERE run_id = ?")
    .bind(runId)
    .first<{ mode: string; created_at: number }>();
  if (!run) return null;
  const labels = (
    await db
      .prepare(
        `SELECT l.h AS h, l.status AS status, COALESCE(l.death_reason, '') AS death_reason, COUNT(*) AS n
         FROM backfill_labels l JOIN backfill_pools bp ON bp.pool_address = l.pool_address
         WHERE ${run.mode === "label_only" ? "l.labelled_at >= ?" : "bp.run_id = ?"} GROUP BY l.h, l.status, l.death_reason`,
      )
      .bind(run.mode === "label_only" ? run.created_at : runId)
      .all<{ h: number; status: string; death_reason: string; n: number }>()
  ).results;
  if (run.mode === "label_only") return { mode: "label_only", labels };
  const pools = (
    await db
      .prepare(
        "SELECT status, COALESCE(reason, '') AS reason, COUNT(*) AS n FROM backfill_pools WHERE run_id = ? GROUP BY status, reason",
      )
      .bind(runId)
      .all<{ status: string; reason: string; n: number }>()
  ).results;
  const points = (
    await db
      .prepare(
        `SELECT pt.offset_h AS offset_h, pt.in_scope AS in_scope, COALESCE(pt.scope_reason, '') AS reason, COUNT(*) AS n
         FROM backfill_points pt JOIN backfill_pools bp ON bp.pool_address = pt.pool_address
         WHERE bp.run_id = ? GROUP BY pt.offset_h, pt.in_scope, pt.scope_reason`,
      )
      .bind(runId)
      .all<{ offset_h: number; in_scope: number; reason: string; n: number }>()
  ).results;
  const slices = await db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(pools), 0) AS sampled, COALESCE(SUM(candidates), 0) AS candidates,
         COALESCE(SUM(truncated), 0) AS truncated, COALESCE(SUM(invalid), 0) AS invalid, COALESCE(SUM(listed), 0) AS listed
       FROM backfill_progress WHERE run_id = ? AND status = 'done' AND COALESCE(kind, 'sample') = 'sample'`,
    )
    .bind(runId)
    .first<{ n: number; sampled: number; candidates: number; truncated: number; invalid: number; listed: number }>();
  return { mode: "full", slices, pools, points, labels };
}

type InitResult = { params: string; proxy: string | null; status: string; mode: string };

export class BackfillWorkflow extends WorkflowEntrypoint<Env, WorkflowPayload> {
  override async run(event: WorkflowEvent<WorkflowPayload>, step: WorkflowStep) {
    const payload = WorkflowPayload.parse(event.payload);
    try {
      return await this.runInner(payload, step);
    } catch (e) {
      // Security review M3: an uncaught error never leaves the run row `running` (which would block new runs).
      const message = errMessage(e);
      jsonLog("error", "backfill.run_failed", { run_id: payload.run_id, message });
      await step.do("finish failed", async () => finishRun(this.env.DB, payload.run_id, "failed", message));
      return { failed: message };
    }
  }

  private async runInner({ run_id: runId, slices, probes }: WorkflowPayload, step: WorkflowStep) {
    const init = await step.do("init", async (): Promise<InitResult> => {
      const row = await this.env.DB.prepare(
        "SELECT params_json, proxy_json, status, mode FROM backfill_runs WHERE run_id = ?",
      )
        .bind(runId)
        .first<{ params_json: string; proxy_json: string | null; status: string; mode: string }>();
      if (!row) throw new Error(`unknown backfill run ${runId}`);
      return { params: row.params_json, proxy: row.proxy_json, status: row.status, mode: row.mode };
    });
    if (init.status !== "running") return { stopped: init.status };
    const p = BackfillParams.parse(JSON.parse(init.params));
    const rules = offsetRules(init.proxy);
    const deps = () => backfillDeps(this.env, runId, p.day_cap_frac);
    const stop = async (reason: string) => {
      await step.do("finish", async () => finishRun(this.env.DB, runId, "stopped", reason));
      return { stopped: reason };
    };

    const listing: Array<{ t: number; probe: "forward" | "baseline" | null }> = [
      ...slices.map((t) => ({ t, probe: null })),
      ...probes.map((x) => ({ t: x.t, probe: x.mode })),
    ];
    for (const { t, probe } of listing) {
      for (const dex of p.dexes) {
        const name = probe === null ? `slice:${t}:${dex}` : `probe:${probe}:${t}:${dex}`;
        // A slice that keeps failing is left undone (a later run lists it again); the run goes on.
        const r = await step
          .do(name, STEP, async () =>
            probe === null ? discoverSlice(deps(), runId, p, t, dex) : probeSlice(deps(), runId, p, t, dex, probe),
          )
          .catch((e: unknown) => {
            jsonLog("error", "backfill.slice_failed", { slice: name, message: errMessage(e) });
            return { kind: "failed" as const };
          });
        if (r.kind === "stop") return stop(r.reason);
      }
    }

    // Pools: page the next batch of addresses from D1 (small step result), then process it.
    const where =
      init.mode === "label_only" ? "status = 'featured'" : "run_id = ? AND status IN ('pending', 'featured')";
    let cursor = "";
    let processed = 0;
    for (let k = 0; ; k++) {
      const after = cursor;
      const batch = await step.do(`page:${k}`, STEP, async () => {
        const stmt = this.env.DB.prepare(
          `SELECT pool_address FROM backfill_pools WHERE ${where} AND pool_address > ? ORDER BY pool_address LIMIT ?`,
        );
        const rows = await (init.mode === "label_only"
          ? stmt.bind(after, POOLS_PER_STEP)
          : stmt.bind(runId, after, POOLS_PER_STEP)
        ).all<{ pool_address: string }>();
        return rows.results.map((x) => x.pool_address);
      });
      if (!batch.length) break;
      cursor = batch.at(-1) ?? cursor;
      const r = await step
        .do(`pools:${k}`, STEP, async () => {
          for (const addr of batch) {
            const out = await processBackfillPool(deps(), runId, p, rules, addr);
            if (out.kind === "stop") return out;
            // A transient error (rate wait, network, R2) throws so the step retries with backoff; pools already
            // done are no-ops, and a pool's own error counter skips it after MAX_POOL_ERRORS.
            if (out.kind === "error") throw new Error(`backfill pool ${addr}: ${out.message}`);
          }
          return { kind: "ok" as const, n: batch.length };
        })
        .catch((e: unknown) => {
          jsonLog("error", "backfill.batch_failed", { batch: k, message: errMessage(e) });
          return { kind: "failed" as const };
        });
      if (r.kind === "stop") return stop(r.reason);
      processed += batch.length;
    }
    await step.do("finish", async () => finishRun(this.env.DB, runId, "done", null));
    return { done: processed };
  }
}
