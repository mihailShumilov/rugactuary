import { createFileRoute } from "@tanstack/react-router";
import { BuyableBoard, HomeBoard } from "@/components/token/latest-board";
import { MintSearch } from "@/components/token/mint-search";
import { SampleHero } from "@/components/token/sample-hero";
import { ModeBanner, Sticker } from "@/components/token/ui";

export const Route = createFileRoute("/")({ component: Landing });

function Landing() {
  return (
    <>
      <ModeBanner />
      <div className="mx-auto max-w-content px-4 py-10 md:px-6 md:py-16">
        <div className="grid items-start gap-10 lg:grid-cols-12 lg:gap-12">
          <div className="lg:col-span-7">
            <Sticker>survivorship-free risk pricing</Sticker>
            <h1 className="mt-6 text-3xl font-extrabold tracking-[-0.03em] md:text-[56px] md:leading-[1.02]">
              the odds it dies, the price of being wrong, and the most you should ape.
            </h1>
            <p className="mt-6 max-w-2xl text-base text-muted">
              death probabilities for long-tail Solana tokens, with expected loss, exit slippage and a max position size
              for your risk budget. calibration is published as forecasts resolve. every forecast is committed on Solana
              before its outcome is known, so the track record can't be rewritten.
            </p>
            <div className="mt-8 max-w-2xl">
              <MintSearch />
            </div>
          </div>
          <div className="lg:col-span-5">
            <SampleHero />
          </div>
        </div>
        <div className="mt-12 space-y-8 md:mt-16 md:space-y-10">
          <HomeBoard />
          <BuyableBoard />
        </div>
      </div>
    </>
  );
}
