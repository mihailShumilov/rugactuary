/**
 * One-off: fill pools.base_name / base_symbol from megafilter responses already stored in R2 RAW (they were fetched
 * with include=base_token,quote_token). Zero CoinGecko calls. Resumable by R2 list cursor; only fills NULLs.
 */
import { tokenLabelsFromIncluded } from "@rug-actuary/core";

export const LABELS_RAW_PREFIX = "raw/megafilterPools/";

export type LabelsBackfillResult = { objects: number; labels: number; updated: number; cursor: string | null };

export async function backfillTokenLabels(
  db: D1Database,
  raw: R2Bucket,
  opts: { cursor?: string; limit: number },
): Promise<LabelsBackfillResult> {
  const page = await raw.list({
    prefix: LABELS_RAW_PREFIX,
    limit: opts.limit,
    ...(opts.cursor ? { cursor: opts.cursor } : {}),
  });
  const labels = new Map<string, { name: string | null; symbol: string | null }>();
  for (const obj of page.objects) {
    const body = await raw.get(obj.key);
    if (!body) continue;
    let json: unknown;
    try {
      json = JSON.parse(await body.text());
    } catch {
      continue; // a truncated raw object carries no labels; the next one for the same mint will
    }
    const included = typeof json === "object" && json !== null ? (json as { included?: unknown }).included : undefined;
    for (const [mint, l] of tokenLabelsFromIncluded(included)) if (!labels.has(mint)) labels.set(mint, l);
  }
  let updated = 0;
  const stmts = [...labels].map(([mint, l]) =>
    db
      .prepare(
        `UPDATE pools SET base_name = COALESCE(base_name, ?), base_symbol = COALESCE(base_symbol, ?)
         WHERE base_mint = ? AND (base_name IS NULL OR base_symbol IS NULL)`,
      )
      .bind(l.name, l.symbol, mint),
  );
  for (let i = 0; i < stmts.length; i += 100) {
    const res = await db.batch(stmts.slice(i, i + 100));
    for (const r of res) updated += r.meta.changes ?? 0;
  }
  return {
    objects: page.objects.length,
    labels: labels.size,
    updated,
    cursor: page.truncated ? page.cursor : null,
  };
}
