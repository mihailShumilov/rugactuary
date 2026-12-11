/**
 * "check the connected wallet" on /wallet. Connecting only reads the public address from the wallet: nothing is
 * signed, and the address goes to the URL fragment like a pasted one (never stored). Lazy chunk (wallet stack).
 */
import { shortAddress } from "@rug-actuary/core";
import { useNavigate } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { ConnectedBar, NO_WALLET_HINT, useWalletSession, WalletChooser } from "./wallet-session";

export default function ConnectedWalletCheckPanel() {
  const session = useWalletSession();
  const navigate = useNavigate();
  const { account } = session;
  return (
    <div className="min-h-[7.5rem] md:min-h-[4.75rem]">
      <p className="text-sm font-bold">or use a connected wallet</p>
      {account ? (
        <div className="mt-3 space-y-2">
          <Button
            type="button"
            size="lg"
            variant="outline"
            className="min-h-11 w-full sm:w-auto sm:px-8"
            onClick={() => void navigate({ to: "/wallet", hash: account })}
          >
            check {shortAddress(account)}
          </Button>
          <ConnectedBar session={session} />
        </div>
      ) : (
        <WalletChooser session={session} noWallet={<p className="text-sm text-muted">{NO_WALLET_HINT}</p>} />
      )}
      <p className="mt-2 text-xs text-muted">connecting only shares your public address. nothing is signed.</p>
    </div>
  );
}
