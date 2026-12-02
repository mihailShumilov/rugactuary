export const CRON_COLLECT = "*/15 * * * *";
export const CRON_RESOLVE = "7 * * * *";
export const CRON_NIGHTLY = "40 3 * * *";

import { pilotTick } from "./pilot/m0-pilot";

/** Cron dispatch (BUILD_SPEC §6.6). Stubs until M2, except the M0 pilot on the collect tick. */
export async function handleScheduled(controller: ScheduledController, env: Env): Promise<string> {
  const job =
    controller.cron === CRON_COLLECT
      ? "collect"
      : controller.cron === CRON_RESOLVE
        ? "resolve"
        : controller.cron === CRON_NIGHTLY
          ? "nightly"
          : "unknown";
  console.log(JSON.stringify({ level: "info", event: `cron.${job}`, cron: controller.cron, stub: true }));
  if (job === "collect" && env.MODE === "live" && env.COINGECKO_API_KEY) {
    try {
      const gate = env.CG_GATE.get(env.CG_GATE.idFromName("global"));
      const res = await pilotTick({ bucket: env.RAW, gate, apiKey: env.COINGECKO_API_KEY });
      console.log(JSON.stringify({ level: "info", event: "pilot.tick", ...res }));
    } catch (err) {
      console.error(JSON.stringify({ level: "error", event: "pilot.tick_failed", message: (err as Error).message }));
    }
  }
  return job;
}
