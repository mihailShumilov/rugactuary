import { createFileRoute, Link } from "@tanstack/react-router";
import { BlinkCard } from "@/components/blink/blink-card";
import { MintSearch } from "@/components/token/mint-search";
import { Card, ModeBanner } from "@/components/token/ui";
import { MINT_RE } from "@/lib/mint";

export const Route = createFileRoute("/blink/$mint")({ component: BlinkPage });

/** `/blink/<mint>`: our Solana Action rendered as a Blink by this site (a first-party Blink client). */
function BlinkPage() {
  const { mint } = Route.useParams();
  return (
    <>
      <ModeBanner />
      <div className="mx-auto max-w-content px-4 py-8 md:px-6 md:py-12">
        <h1 className="text-xl font-extrabold tracking-tight md:text-2xl">blink preview</h1>
        <p className="mt-2 max-w-2xl text-sm text-muted">
          the capped-buy Solana Action for this token, drawn the way a Blink client draws it.{" "}
          <Link to="/blink" className="inline-flex min-h-11 items-center text-link underline underline-offset-2">
            another token
          </Link>
        </p>
        <div className="mt-6">
          {MINT_RE.test(mint) ? (
            <BlinkCard mint={mint} />
          ) : (
            <Card shadow="pink" className="max-w-xl">
              <p role="alert" className="font-bold">
                that doesn't look like a solana address (32 to 44 base58 characters).
              </p>
              <div className="mt-4">
                <MintSearch to="/blink/$mint" cta="show the blink" />
              </div>
            </Card>
          )}
        </div>
      </div>
    </>
  );
}
