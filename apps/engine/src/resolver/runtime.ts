/** Wires Worker env → resolver deps, and the resolve / nightly cron entries. */

import { makeClient } from "../collector/cg";
import { advanceBatch } from "../committer/committer";
import { D1CommitterStore } from "../committer/d1-store";
import type { Log } from "../committer/ports";
import { committerConfigured, committerDeps, redact } from "../committer/runtime";
import { runConfirmatoryOnce, writeMetricsSnapshot } from "./metrics";
import { type ResolverDeps, type ResolveSummary, resolveTick } from "./resolve";

const HEX64 = /^[0-9a-f]{64}$/;

export type ResolverEnvOptions = { fetchImpl?: typeof fetch; now?: () => number; maxOhlcvCalls?: number };

export function resolverDeps(env: Env, log: Log, opts: ResolverEnvOptions = {}): ResolverDeps {
  const gate = env.CG_GATE.get(env.CG_GATE.idFromName("global"));
  return {
    db: env.DB,
    cg: makeClient({
      apiKey: env.COINGECKO_API_KEY ?? "",
      gate,
      raw: env.RAW, // every OHLCV response (incl. the first valid series) is kept in R2 RAW
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    }),
    store: new D1CommitterStore(env.DB),
    now: opts.now ?? (() => Math.floor(Date.now() / 1000)),
    log,
    protocolHash: env.PROTOCOL_HASH && HEX64.test(env.PROTOCOL_HASH) ? env.PROTOCOL_HASH : null,
    publicBaseUrl: env.PUBLIC_BASE_URL?.replace(/\/+$/, "") ?? null,
    ...(opts.maxOhlcvCalls !== undefined ? { maxOhlcvCalls: opts.maxOhlcvCalls } : {}),
  };
}

const errFields = (e: unknown) => ({
  error: e instanceof Error ? e.name : "unknown",
  message: e instanceof Error ? redact(e.message).slice(0, 200) : null,
});

/**
 * Resolve cron (`7 * * * *`): resolve matured predictions, seal resolve batches, send them when the committer is
 * configured (otherwise the collect cron's committer picks them up), then the hourly metrics snapshot. Each step is
 * isolated: a failure is logged and the next step still runs.
 */
export async function runResolveCron(
  env: Env,
  log: Log,
  opts: ResolverEnvOptions = {},
): Promise<ResolveSummary | null> {
  let summary: ResolveSummary | null = null;
  const deps = resolverDeps(env, log, opts);
  if (env.COINGECKO_API_KEY) {
    try {
      summary = await resolveTick(deps);
      log("info", "resolver.tick", {
        candidates: summary.candidates,
        ohlcvCalls: summary.ohlcvCalls,
        ohlcvValid: summary.ohlcvValid,
        ohlcvFailedAttempts: summary.ohlcvFailedAttempts,
        ohlcvStopped: summary.ohlcvStopped,
        waiting: summary.waiting,
        dead: summary.dead,
        alive: summary.alive,
        unresolvable: summary.unresolvable,
        invalid: summary.invalid,
        batches: summary.batches.join(","),
      });
    } catch (e) {
      log("error", "resolver.tick_failed", errFields(e));
    }
  }
  if (summary && summary.batches.length > 0 && committerConfigured(env)) {
    try {
      const cd = await committerDeps(env, log);
      for (const id of summary.batches) {
        const row = await cd.store.getBatch(id);
        if (!row) continue;
        try {
          const r = await advanceBatch(cd, row);
          log("info", "resolver.batch_commit", { batchId: id, state: r.state });
        } catch (e) {
          // The collect cron's committer retries in-flight batches with its failure bookkeeping.
          log("error", "resolver.batch_commit_failed", { batchId: id, ...errFields(e) });
        }
      }
    } catch (e) {
      log("error", "resolver.committer_unavailable", errFields(e));
    }
  }
  try {
    await writeMetricsSnapshot(env.DB, deps.now(), log, { bootstrap: false, bucket: env.PUBLIC });
  } catch (e) {
    log("error", "resolver.metrics_failed", errFields(e));
  }
  return summary;
}

/** Nightly cron (`40 3 * * *`): metrics snapshot with the bootstrap CIs (the heaviest job; runs alone). */
export async function runNightlyMetrics(env: Env, log: Log, now = Math.floor(Date.now() / 1000)): Promise<void> {
  try {
    await writeMetricsSnapshot(env.DB, now, log, { bootstrap: true, bucket: env.PUBLIC });
  } catch (e) {
    log("error", "nightly.metrics_failed", errFields(e));
  }
}

/**
 * Early nightly cron (`25 3 * * *`): the one-time confirmatory test. A separate invocation from the metrics
 * snapshot, so the snapshot's CPU time can never starve it (9 Dec 2026: the combined job hit the CPU limit).
 */
export async function runConfirmatoryCron(env: Env, log: Log, now = Math.floor(Date.now() / 1000)): Promise<void> {
  try {
    // A no-op before 2026-12-15 00:00 UTC and once a result is stored (protocol P1 §7).
    await runConfirmatoryOnce(env.DB, now, log, { bucket: env.PUBLIC });
  } catch (e) {
    log("error", "nightly.confirmatory_failed", errFields(e));
  }
}
