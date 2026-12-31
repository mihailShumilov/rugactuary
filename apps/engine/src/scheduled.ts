export const CRON_COLLECT = "*/15 * * * *";
export const CRON_RESOLVE = "7 * * * *";
export const CRON_NIGHTLY = "40 3 * * *";
export const CRON_NIGHTLY_EARLY = "25 3 * * *";
export const CRON_CONFIRMATORY = "35 3-23 * * *";

import { createCoinGeckoClient } from "@rug-actuary/coingecko";
import { activeModelHash } from "@rug-actuary/db";
import { makeClient } from "./collector/cg";
import { collectDeps, collectTick, outageTick } from "./collector/collect";
import { checkKey } from "./collector/key-health";
import { recordSolPrice } from "./collector/sol-price";
import { runCommitter } from "./committer/committer";
import { autoCommitConfirmatory } from "./committer/confirmatory-cron";
import { ConcurrencyConflict } from "./committer/ports";
import { committerConfigured, committerDeps, jsonLog, redact } from "./committer/runtime";
import { exportDataset } from "./dataset/export";
import { refreshWebAggregates } from "./export/web-aggregates";
import { recordGateUsage } from "./gate/usage-snapshot";
import { pilotTick } from "./pilot/m0-pilot";
import { runConfirmatoryCron, runNightlyMetrics, runResolveCron } from "./resolver/runtime";

/** False while CoinGecko rejects the key (key-health.ts). A failed check never stops the feed by itself. */
async function keyUsable(env: Env): Promise<boolean> {
  try {
    const gate = env.CG_GATE.get(env.CG_GATE.idFromName("global"));
    const cg = env.COINGECKO_API_KEY ? makeClient({ apiKey: env.COINGECKO_API_KEY, gate }) : null;
    return await checkKey({ db: env.DB, cg, now: () => Math.floor(Date.now() / 1000), log: jsonLog });
  } catch (err) {
    jsonLog("error", "cg_key.check_failed", { error: err instanceof Error ? err.name : "unknown" });
    return Boolean(env.COINGECKO_API_KEY);
  }
}

/** Cron dispatch (BUILD_SPEC §6.6): collect (pilot, collector, committer), resolve, nightly metrics. */
export async function handleScheduled(controller: ScheduledController, env: Env): Promise<string> {
  const job =
    controller.cron === CRON_COLLECT
      ? "collect"
      : controller.cron === CRON_RESOLVE
        ? "resolve"
        : controller.cron === CRON_NIGHTLY
          ? "nightly"
          : controller.cron === CRON_NIGHTLY_EARLY
            ? "nightly_early"
            : controller.cron === CRON_CONFIRMATORY
              ? "confirmatory"
              : "unknown";
  console.log(JSON.stringify({ level: "info", event: `cron.${job}`, cron: controller.cron }));
  const usable = (job === "collect" || job === "resolve") && env.MODE === "live" ? await keyUsable(env) : false;
  if (job === "collect" && env.MODE === "live" && !usable) {
    try {
      const modelHash = await activeModelHash(env.DB, env.MODEL_HASH);
      const res = await outageTick({ db: env.DB, now: () => Math.floor(Date.now() / 1000), modelHash });
      jsonLog("warn", "collector.key_outage", res);
    } catch (err) {
      jsonLog("error", "collector.outage_tick_failed", { error: err instanceof Error ? err.name : "unknown" });
    }
  }
  if (job === "collect" && usable && env.COINGECKO_API_KEY) {
    try {
      const gate = env.CG_GATE.get(env.CG_GATE.idFromName("global"));
      const res = await pilotTick({ bucket: env.RAW, gate, apiKey: env.COINGECKO_API_KEY });
      console.log(JSON.stringify({ level: "info", event: "pilot.tick", ...res }));
    } catch (err) {
      const e = err as Error;
      // CoinGeckoHttpError carries part of the response body: redact and cap it.
      console.error(
        JSON.stringify({
          level: "error",
          event: "pilot.tick_failed",
          name: e.name,
          message: redact(e.message).slice(0, 200),
        }),
      );
    }
  }
  if (job === "collect" && usable && env.COINGECKO_API_KEY) {
    try {
      // Forward collector (ADR 002): discover, snapshot due decision points, enqueue PoolJobs, window-end reserves.
      const summary = await collectTick({
        ...collectDeps(env, jsonLog),
        modelHash: await activeModelHash(env.DB, env.MODEL_HASH),
      });
      jsonLog("info", "collector.tick", summary);
    } catch (err) {
      jsonLog("error", "collector.tick_failed", {
        error: err instanceof Error ? err.name : "unknown",
        message: err instanceof Error ? redact(err.message).slice(0, 200) : null,
      });
    }
  }
  if (job === "collect" && usable && env.COINGECKO_API_KEY) {
    try {
      // SOL/USD for the web Worker's capped-buy price cross-check (ADR 008, security review M3).
      const gate = env.CG_GATE.get(env.CG_GATE.idFromName("global"));
      const cg = createCoinGeckoClient({ apiKey: env.COINGECKO_API_KEY, gate });
      const usd = await recordSolPrice(env.DB, cg, Math.floor(Date.now() / 1000));
      jsonLog("info", "sol_price.recorded", { usd });
    } catch (err) {
      jsonLog("error", "sol_price.failed", { error: err instanceof Error ? err.name : "unknown" });
    }
  }
  if (job === "collect" && env.MODE === "live" && committerConfigured(env)) {
    try {
      // Drives in-flight batches (incl. the protocol memo) and seals cycles with pending predictions.
      const results = await runCommitter(await committerDeps(env));
      jsonLog("info", "committer.run", { batches: results.length });
    } catch (err) {
      jsonLog("error", "committer.run_failed", {
        error: err instanceof Error ? err.name : "unknown",
        message: err instanceof Error ? redact(err.message) : null,
      });
    }
  }
  if (job === "collect" && env.MODE === "live") {
    try {
      // Gate ledger to D1 for the web /api/status (the web Worker has no gate binding).
      const gate = env.CG_GATE.get(env.CG_GATE.idFromName("global"));
      await recordGateUsage(env.DB, gate, Math.floor(Date.now() / 1000));
    } catch (err) {
      jsonLog("error", "gate.usage_snapshot_failed", { error: err instanceof Error ? err.name : "unknown" });
    }
  }
  if (job === "collect" && env.MODE === "live") {
    try {
      if (await refreshWebAggregates(env.DB, Math.floor(Date.now() / 1000)))
        jsonLog("info", "web_aggregates.stored", {});
    } catch (err) {
      jsonLog("error", "web_aggregates.failed", {
        error: err instanceof Error ? err.name : "unknown",
        message: err instanceof Error ? redact(err.message).slice(0, 200) : null,
      });
    }
  }
  if (job === "resolve" && env.MODE === "live") {
    // Resolver (BUILD_SPEC §6.6 B): outcomes, resolve batches, hourly metrics. Budget refusals wait for the next hour.
    // Key outage: only what is already stored is resolved; a rejected key is never an OHLCV attempt (protocol §3).
    await runResolveCron(env, jsonLog, usable ? {} : { maxOhlcvCalls: 0 });
  }
  if (job === "nightly_early" && env.MODE === "live") {
    // Confirmatory test and dataset export: separate from the metrics snapshot, which is CPU-heavy (9 Dec 2026).
    await runConfirmatoryCron(env, jsonLog);
    try {
      // Dataset export for ml/ (BUILD_SPEC §6.6 D, ADR 007): D1 only, no CoinGecko call.
      const out = await exportDataset(env.DB, env.RAW, Math.floor(Date.now() / 1000));
      jsonLog("info", "dataset.exported", {
        forward: out.forward.key,
        backfill: out.backfill.key,
        skipped: JSON.stringify(out.skipped),
      });
    } catch (err) {
      jsonLog("error", "dataset.export_failed", {
        error: err instanceof Error ? err.name : "unknown",
        message: err instanceof Error ? redact(err.message).slice(0, 200) : null,
      });
    }
  }
  if (job === "confirmatory" && env.MODE === "live") {
    // Retries the one-time test if the 03:25 run stored nothing, then sends its memo. A no-op before 15 Dec 2026
    // 00:00 UTC and once the memo is confirmed.
    await runConfirmatoryCron(env, jsonLog);
    try {
      const res = await autoCommitConfirmatory(env.DB, () => committerDeps(env), Math.floor(Date.now() / 1000));
      if (res) jsonLog(res.state === "failed" ? "error" : "info", "confirmatory.memo", { state: res.state });
    } catch (err) {
      // Losing a race to another run is normal: that run sends the memo, and the next hour checks it.
      const raced = err instanceof ConcurrencyConflict;
      jsonLog(raced ? "info" : "error", raced ? "confirmatory.memo_raced" : "confirmatory.memo_failed", {
        error: err instanceof Error ? err.name : "unknown",
        message: err instanceof Error ? redact(err.message).slice(0, 200) : null,
      });
    }
  }
  if (job === "nightly" && env.MODE === "live") await runNightlyMetrics(env, jsonLog);
  return job;
}
