export const CRON_COLLECT = "*/15 * * * *";
export const CRON_RESOLVE = "7 * * * *";
export const CRON_NIGHTLY = "40 3 * * *";

/** Cron dispatch (BUILD_SPEC §6.6). Stubs until M2. */
export async function handleScheduled(controller: ScheduledController, _env: Env): Promise<string> {
  const job =
    controller.cron === CRON_COLLECT
      ? "collect"
      : controller.cron === CRON_RESOLVE
        ? "resolve"
        : controller.cron === CRON_NIGHTLY
          ? "nightly"
          : "unknown";
  console.log(JSON.stringify({ level: "info", event: `cron.${job}`, cron: controller.cron, stub: true }));
  return job;
}
