// Secrets are set with `wrangler secret put` and never appear in wrangler.jsonc,
// so `wrangler types` cannot see them. Optional: fixtures mode runs without keys.
interface Env {
  COINGECKO_API_KEY?: string;
  HELIUS_RPC_URL?: string;
  COMMITTER_SECRET_KEY?: string;
  ADMIN_TOKEN?: string;
  /** Opens /retrain/* only (ADR 012); held by the nightly GitHub Actions job. */
  RETRAIN_TOKEN?: string;
  PUBLIC_BASE_URL?: string;
  MODEL_HASH?: string;
  PROTOCOL_HASH?: string;
}
