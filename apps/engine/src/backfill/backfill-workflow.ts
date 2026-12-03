/**
 * Durable historical backfill (BUILD_SPEC §6.6 C, ADR 007). Started by `POST /admin/backfill`, which writes the
 * `backfill_runs` row (parameters, credit cap, reserve proxy) first; the instance id is the run id.
 *
 * Steps: one per (creation hour, DEX) slice (discovery and sampling), then one per sampled pool (features and
 * labels). Every step is idempotent through D1 state (`backfill_progress`, `backfill_pools.status`), so a retried
 * step, a resumed instance or a new run over the same window never duplicates rows. The run stops at the first
 * budget refusal (run cap, the gate's dayCapFrac reservation, daily or hard cap), a 401, or a stop request.
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { z } from "zod";
import { makeClient } from "../collector/cg";
import { jsonLog } from "../committer/runtime";
import { runCappedGate } from "./budget";
import { type BackfillDeps, discoverSlice } from "./discover";
import { BackfillParams, type RunRow, sliceStarts } from "./params";
import { processBackfillPool } from "./pool";

export const WorkflowPayload = z.strictObject({ run_id: z.string().regex(/^bf-[A-Za-z0-9-]{1,60}$/) });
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

export async function finishRun(db: D1Database, runId: string, status: RunRow["status"], reason: string | null) {
  const summary = await runSummary(db, runId);
  await db
    .prepare(
      "UPDATE backfill_runs SET status = ?, reason = COALESCE(?, reason), summary_json = ?, updated_at = ? WHERE run_id = ? AND status IN ('running', 'stopping')",
    )
    .bind(status, reason, JSON.stringify(summary), Math.floor(Date.now() / 1000), runId)
    .run();
}

export async function runSummary(db: D1Database, runId: string) {
  const run = await db
    .prepare("SELECT params_json FROM backfill_runs WHERE run_id = ?")
    .bind(runId)
    .first<{ params_json: string }>();
  if (!run) return null;
  const p = BackfillParams.parse(JSON.parse(run.params_json));
  const window = [p.created_from, p.created_to];
  const pools = (
    await db
      .prepare(
        "SELECT status, COALESCE(reason, '') AS reason, COUNT(*) AS n FROM backfill_pools WHERE created_at >= ? AND created_at < ? GROUP BY status, reason",
      )
      .bind(...window)
      .all<{ status: string; reason: string; n: number }>()
  ).results;
  const points = (
    await db
      .prepare(
        `SELECT pt.in_scope AS in_scope, COALESCE(pt.scope_reason, '') AS reason, COUNT(*) AS n FROM backfill_points pt
         JOIN backfill_pools bp ON bp.pool_address = pt.pool_address
         WHERE bp.created_at >= ? AND bp.created_at < ? GROUP BY pt.in_scope, pt.scope_reason`,
      )
      .bind(...window)
      .all<{ in_scope: number; reason: string; n: number }>()
  ).results;
  const labels = (
    await db
      .prepare(
        `SELECT l.h AS h, l.status AS status, COALESCE(l.death_reason, '') AS death_reason, COUNT(*) AS n
         FROM backfill_labels l JOIN backfill_pools bp ON bp.pool_address = l.pool_address
         WHERE bp.created_at >= ? AND bp.created_at < ? GROUP BY l.h, l.status, l.death_reason`,
      )
      .bind(...window)
      .all<{ h: number; status: string; death_reason: string; n: number }>()
  ).results;
  const slices = await db
    .prepare(
      "SELECT COUNT(*) AS n, COALESCE(SUM(pools), 0) AS sampled, COALESCE(SUM(candidates), 0) AS candidates, COALESCE(SUM(truncated), 0) AS truncated FROM backfill_progress WHERE status = 'done' AND CAST(substr(slice_key, 1, instr(slice_key, ':') - 1) AS INTEGER) >= ? AND CAST(substr(slice_key, 1, instr(slice_key, ':') - 1) AS INTEGER) < ?",
    )
    .bind(...window)
    .first<{ n: number; sampled: number; candidates: number; truncated: number }>();
  return { slices, pools, points, labels };
}

export class BackfillWorkflow extends WorkflowEntrypoint<Env, WorkflowPayload> {
  override async run(event: WorkflowEvent<WorkflowPayload>, step: WorkflowStep) {
    const { run_id: runId } = WorkflowPayload.parse(event.payload);
    const init = await step.do("init", async () => {
      const row = await this.env.DB.prepare(
        "SELECT params_json, min_vol_6h_usd, status FROM backfill_runs WHERE run_id = ?",
      )
        .bind(runId)
        .first<{ params_json: string; min_vol_6h_usd: number | null; status: string }>();
      if (!row) throw new Error(`unknown backfill run ${runId}`);
      return { params: row.params_json, minVol: row.min_vol_6h_usd, status: row.status };
    });
    if (init.status !== "running") return { stopped: init.status };
    const p = BackfillParams.parse(JSON.parse(init.params));
    const deps = () => backfillDeps(this.env, runId, p.day_cap_frac);

    for (const t of sliceStarts(p)) {
      for (const dex of p.dexes) {
        // A slice that keeps failing is left undone (a later run lists it again); the run goes on.
        const r = await step
          .do(`slice:${t}:${dex}`, STEP, async () => discoverSlice(deps(), runId, p, t, dex))
          .catch((e: unknown) => {
            jsonLog("error", "backfill.slice_failed", {
              slice: `${t}:${dex}`,
              message: e instanceof Error ? e.message.slice(0, 200) : "unknown",
            });
            return { kind: "failed" as const };
          });
        if (r.kind === "stop") {
          await step.do("finish", async () => finishRun(this.env.DB, runId, "stopped", r.reason));
          return { stopped: r.reason };
        }
      }
    }

    const pools = await step.do("list pools", async () => {
      const rows = await this.env.DB.prepare(
        "SELECT pool_address FROM backfill_pools WHERE status IN ('pending', 'featured') AND created_at >= ? AND created_at < ? ORDER BY created_at, pool_address",
      )
        .bind(p.created_from, p.created_to)
        .all<{ pool_address: string }>();
      return rows.results.map((x) => x.pool_address);
    });

    for (const addr of pools) {
      const r = await step
        .do(`pool:${addr}`, STEP, async () => {
          const out = await processBackfillPool(deps(), runId, p, init.minVol, addr);
          // A transient error (rate wait, network, R2) throws so the step retries with backoff; the pool's own error
          // counter skips it after MAX_POOL_ERRORS.
          if (out.kind === "error") throw new Error(`backfill pool ${addr}: ${out.message}`);
          return out;
        })
        .catch((e: unknown) => ({ kind: "error" as const, message: e instanceof Error ? e.message : "unknown" }));
      if (r.kind === "stop") {
        await step.do("finish", async () => finishRun(this.env.DB, runId, "stopped", r.reason));
        return { stopped: r.reason };
      }
    }
    await step.do("finish", async () => finishRun(this.env.DB, runId, "done", null));
    return { done: pools.length };
  }
}
