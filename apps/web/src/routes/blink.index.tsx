import { createFileRoute } from "@tanstack/react-router";
import { MintSearch } from "@/components/token/mint-search";
import { Card, ModeBanner } from "@/components/token/ui";

export const Route = createFileRoute("/blink/")({ component: BlinkIndex });

function BlinkIndex() {
  return (
    <>
      <ModeBanner />
      <div className="mx-auto max-w-content px-4 py-8 md:px-6 md:py-12">
        <h1 className="text-xl font-extrabold tracking-tight md:text-2xl">blink preview</h1>
        <Card shadow="cyan" className="mt-6 max-w-3xl">
          <p className="text-sm text-muted">
            every token page has a public Solana Action (a Blink): the odds, the max size for your max loss if it dies,
            and capped buy buttons. paste a token address to see it rendered by this site, the same way any Blink client
            reads it.
          </p>
          <div className="mt-4">
            <MintSearch to="/blink/$mint" cta="show the blink" />
          </div>
        </Card>
      </div>
    </>
  );
}
