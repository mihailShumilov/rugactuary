import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { MintSearch } from "@/components/token/mint-search";
import { SampleHero } from "@/components/token/sample-hero";
import { Sticker } from "@/components/token/ui";
import { fetchHealth } from "@/lib/api";

export const Route = createFileRoute("/")({ component: Landing });

function Landing() {
  const health = useQuery({ queryKey: ["health"], queryFn: fetchHealth });

  return (
    <div className="mx-auto max-w-content px-4 py-12 md:px-6 md:py-20">
      <Sticker>survivorship-free risk pricing</Sticker>
      <h1 className="mt-6 max-w-3xl text-2xl font-extrabold tracking-[-0.03em] md:text-[64px] md:leading-[1.02]">
        the odds it dies, the price of being wrong, and the most you should ape.
      </h1>
      <p className="mt-6 max-w-2xl text-base text-muted">
        calibrated death probabilities for long-tail Solana tokens, with expected loss, exit slippage and a max position
        size for your risk budget. every forecast is committed on Solana before the outcome, so the track record can't
        be rewritten.
      </p>

      <div className="mt-10 max-w-2xl">
        <MintSearch />
      </div>

      <SampleHero />

      <p className="mt-10 font-mono text-xs text-muted" aria-live="polite">
        {health.isPending && "api: checking…"}
        {health.isError && "api: unreachable"}
        {health.data && `api: ok · mode ${health.data.mode}`}
      </p>
    </div>
  );
}
