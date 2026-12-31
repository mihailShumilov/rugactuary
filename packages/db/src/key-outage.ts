/** Structural subset of D1Database, so this package needs no Workers types. */
type Db = { prepare(sql: string): { first<T>(): Promise<T | null> } };

/** Start of the CoinGecko key outage in progress, or null while the key works. */
export async function openKeyOutage(db: Db): Promise<number | null> {
  const row = await db
    .prepare("SELECT started_at FROM cg_key_outages WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1")
    .first<{ started_at: number }>();
  return row?.started_at ?? null;
}
