import type { ReactNode } from "react";

/** Golden rule 7: attribution on every data view. */
export function Attribution({ children }: { children?: ReactNode }) {
  return (
    <p className="text-xs text-muted">
      <a className="underline underline-offset-2 hover:text-text" href="https://www.coingecko.com/en/api">
        Data provided by CoinGecko
      </a>
      {" · "}
      <a className="underline underline-offset-2 hover:text-text" href="https://www.geckoterminal.com">
        On-chain data provided by GeckoTerminal
      </a>
      {" · "}
      Probabilities and scores are Rug Actuary estimates. Not financial advice.
      {children ? (
        <>
          {" · "}
          {children}
        </>
      ) : null}
    </p>
  );
}
