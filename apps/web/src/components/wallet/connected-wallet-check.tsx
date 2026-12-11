/** Lazy wrapper: the wallet stack loads only on /wallet's form, keeping the initial bundle within budget. */
import { lazy, Suspense } from "react";

const Panel = lazy(() => import("./connected-wallet-check-panel"));

export function ConnectedWalletCheck() {
  return (
    <Suspense
      fallback={
        <div
          aria-busy="true"
          className="h-[7.5rem] md:h-[4.75rem] animate-pulse rounded-md bg-surface-2 motion-reduce:animate-none"
        />
      }
    >
      <Panel />
    </Suspense>
  );
}
