/**
 * `<CappedBuy mint=… />` for the token page. A tiny wrapper: the wallet stack (@solana/kit, kit-plugin-wallet,
 * @solana/react) loads only when this mounts, keeping the initial bundle within the 180 KB gz budget.
 */
import { lazy, Suspense } from "react";
import type { CappedBuyProps } from "./capped-buy-panel";

const Panel = lazy(() => import("./capped-buy-panel"));

export function CappedBuy(props: CappedBuyProps) {
  return (
    <Suspense
      fallback={
        <div
          aria-busy="true"
          className="h-40 animate-pulse rounded-3xl border-[3px] border-text bg-surface-2 motion-reduce:animate-none"
        />
      }
    >
      <Panel {...props} />
    </Suspense>
  );
}

export type { CappedBuyProps };
