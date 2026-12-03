import { formatUsd } from "@rug-actuary/core";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { MintSearch } from "@/components/token/mint-search";
import { Card, Sticker } from "@/components/token/ui";
import { fetchHealth } from "@/lib/api";

export const Route = createFileRoute("/")({ component: Landing });

const riskScale = [
  { token: "bg-risk-low", label: "lower rug risk" },
  { token: "bg-risk-mid", label: "medium rug risk" },
  { token: "bg-risk-high", label: "high rug risk" },
] as const;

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

      <section aria-labelledby="preview-title" className="mt-16 grid gap-6 md:grid-cols-3">
        <h2 id="preview-title" className="sr-only">
          Report preview
        </h2>
        <Card tone="ink" shadow="pink" className="md:col-span-2">
          <p className="text-sm text-on-ink/80">chance it's dead at hour 72</p>
          <p className="holo-text mt-3 font-extrabold leading-[0.9] tracking-[-0.05em] text-[96px]">
            <span aria-hidden>—%</span>
            <span className="sr-only">No estimate yet</span>
          </p>
          <p className="mt-4 font-mono text-xs text-on-ink/80">Rug Actuary estimate · paste a token to see one</p>
        </Card>
        <Card shadow="cyan">
          <p className="text-sm text-muted">max size for a {formatUsd(50)} risk budget</p>
          <p className="mt-3 font-mono text-xl">—</p>
          <ul className="mt-6 space-y-2 text-sm">
            {riskScale.map((r) => (
              <li key={r.label} className="flex items-center gap-2">
                <span aria-hidden className={`inline-block size-3 rounded-sm border-2 border-border ${r.token}`} />
                {r.label}
              </li>
            ))}
          </ul>
        </Card>
      </section>

      <p className="mt-10 font-mono text-xs text-muted" aria-live="polite">
        {health.isPending && "api: checking…"}
        {health.isError && "api: unreachable"}
        {health.data && `api: ok · mode ${health.data.mode}`}
      </p>
    </div>
  );
}
