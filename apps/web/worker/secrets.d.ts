// Secrets set with `wrangler secret put`; invisible to `wrangler types`. Never sent to the browser.
interface Env {
  HELIUS_RPC_URL?: string;
  JUPITER_API_KEY?: string;
  ADMIN_TOKEN?: string;
  PUBLIC_BASE_URL?: string;
  MODEL_HASH?: string;
  // Public (not secret): the committer fee payer, shown in the verify one-liner.
  COMMITTER_ADDRESS?: string;
}
