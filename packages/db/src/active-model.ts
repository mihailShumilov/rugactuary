/** Structural subset of D1Database, so this package needs no Workers types. */
type Db = { prepare(sql: string): { first<T>(): Promise<T | null> } };

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * The active model hash (ADR 012): the latest row of `model_activations`, or `fallback` (the `MODEL_HASH` variable)
 * while nothing was activated. A D1 error propagates: callers must not predict under a guessed model.
 */
export async function activeModelHash(db: Db, fallback: string | undefined): Promise<string | null> {
  const row = await db
    .prepare("SELECT model_hash FROM model_activations ORDER BY id DESC LIMIT 1")
    .first<{ model_hash: string }>();
  const hash = row?.model_hash ?? fallback;
  if (!hash) return null;
  if (!HEX64.test(hash)) throw new Error("active model hash is not 64 lowercase hex chars");
  return hash;
}
