/**
 * One Kit client for the app's wallet flow: Wallet Standard discovery via @solana/kit-plugin-wallet and an RPC that
 * points at the same-origin /api/rpc proxy (the Helius key stays on the server). Loaded lazily with <CappedBuy>.
 */
import { createClient, createSolanaRpc } from "@solana/kit";
import { rpcConnection } from "@solana/kit-plugin-rpc";
import { walletWithoutSigner } from "@solana/kit-plugin-wallet";

function build() {
  const rpcUrl = `${window.location.origin}/api/rpc`;
  return (
    createClient()
      .use(walletWithoutSigner({ chain: "solana:mainnet", storageKey: "rug-actuary:wallet" }))
      // X-RA-Client marks app traffic for the proxy (a custom header also forces a CORS preflight cross-origin).
      .use(rpcConnection(createSolanaRpc(rpcUrl, { headers: { "x-ra-client": "web" } })))
  );
}

export type WalletClient = ReturnType<typeof build>;

let client: WalletClient | null = null;

export function getWalletClient(): WalletClient {
  client ??= build();
  return client;
}
