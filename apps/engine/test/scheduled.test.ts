import { describe, expect, it } from "vitest";
import {
  CRON_COLLECT,
  CRON_CONFIRMATORY,
  CRON_NIGHTLY,
  CRON_NIGHTLY_EARLY,
  CRON_RESOLVE,
  handleScheduled,
} from "../src/scheduled";
import wranglerText from "../wrangler.jsonc?raw";

describe("cron dispatch", () => {
  it("wrangler.jsonc triggers are exactly the crons the engine handles", () => {
    const block = /"crons": \[([\s\S]*?)\n\s*\]/.exec(wranglerText)?.[1] ?? "";
    const crons = [...block.matchAll(/^\s*"([^"]+)"/gm)].map((m) => m[1]);
    expect(crons.sort()).toEqual(
      [CRON_COLLECT, CRON_RESOLVE, CRON_NIGHTLY_EARLY, CRON_CONFIRMATORY, CRON_NIGHTLY].sort(),
    );
  });

  it("the confirmatory cron reaches its job", async () => {
    const controller = { cron: CRON_CONFIRMATORY, scheduledTime: 0, noRetry() {} } as ScheduledController;
    // Not live: the dispatch is checked, no job body runs.
    expect(await handleScheduled(controller, { MODE: "fixtures" } as unknown as Env)).toBe("confirmatory");
  });
});
