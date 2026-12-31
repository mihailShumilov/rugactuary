/** Stores the heavy counts of the public pages (packages/db `aggregates.ts`) so that page views do not compute them. */
import { WEB_AGGREGATE_NAMES, WEB_AGGREGATE_SQL } from "@rug-actuary/db";

/** Just under an hour: with a 15 min cron this recomputes every fourth tick. */
export const WEB_AGGREGATES_EVERY_S = 3_300;

/** Recomputes the counts when they are due. One query at a time, to leave D1 room for the site. */
export async function refreshWebAggregates(db: D1Database, now: number): Promise<boolean> {
  const last = await db.prepare("SELECT computed_at FROM web_aggregates WHERE id = 1").first<{ computed_at: number }>();
  if (last && now - last.computed_at < WEB_AGGREGATES_EVERY_S) return false;
  const out: Record<string, unknown[]> = {};
  for (const name of WEB_AGGREGATE_NAMES) out[name] = (await db.prepare(WEB_AGGREGATE_SQL[name]).all()).results;
  await db
    .prepare("INSERT OR REPLACE INTO web_aggregates (id, computed_at, json) VALUES (1, ?, ?)")
    .bind(now, JSON.stringify(out))
    .run();
  return true;
}
