import { formatUsd } from "@rug-actuary/core";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { fetchHealth } from "@/lib/api";

export const Route = createFileRoute("/")({ component: Landing });

const riskScale = [
  { token: "bg-risk-low", label: "Likely survives" },
  { token: "bg-risk-mid", label: "Uncertain" },
  { token: "bg-risk-high", label: "Likely dies" },
] as const;

function Landing() {
  const health = useQuery({ queryKey: ["health"], queryFn: fetchHealth });

  return (
    <div className="mx-auto max-w-content px-4 py-12 md:px-6 md:py-20">
      <p className="font-mono text-xs uppercase tracking-widest text-accent">Survivorship-free risk pricing</p>
      <h1 className="mt-4 max-w-3xl text-xl font-medium md:text-2xl">
        The probability it dies, the price of being wrong, and the most you should put in.
      </h1>
      <p className="mt-4 max-w-2xl text-base text-muted">
        Calibrated 7-day death probability for long-tail Solana tokens, with expected loss, exit slippage and a maximum
        position size for your risk budget. Every forecast is committed on Solana before the outcome.
      </p>

      <form className="mt-10 max-w-2xl" onSubmit={(e) => e.preventDefault()} aria-label="Token search">
        <label htmlFor="mint" className="text-sm text-muted">
          Paste a Solana token address
        </label>
        <div className="mt-2 flex gap-2">
          <input
            id="mint"
            disabled
            placeholder="Token risk reports arrive in M4"
            className="h-11 w-full rounded-md border bg-surface px-3 font-mono text-sm placeholder:text-muted disabled:opacity-70"
          />
        </div>
      </form>

      <section aria-labelledby="preview-title" className="mt-16 grid gap-4 md:grid-cols-3">
        <h2 id="preview-title" className="sr-only">
          Report preview
        </h2>
        <div className="rounded-lg border bg-surface p-6 md:col-span-2">
          <p className="text-sm text-muted">P(soft death within 7 days)</p>
          <p className="mt-3 font-mono text-hero text-muted">
            <span aria-hidden>—%</span>
            <span className="sr-only">No estimate yet</span>
          </p>
          <p className="mt-4 text-xs text-muted">Rug Actuary estimate · placeholder</p>
        </div>
        <div className="rounded-lg border bg-surface p-6">
          <p className="text-sm text-muted">Max size for a {formatUsd(50)} risk budget</p>
          <p className="mt-3 font-mono text-xl">—</p>
          <ul className="mt-6 space-y-2 text-sm">
            {riskScale.map((r) => (
              <li key={r.label} className="flex items-center gap-2">
                <span aria-hidden className={`inline-block size-3 rounded-sm ${r.token}`} />
                {r.label}
              </li>
            ))}
          </ul>
        </div>
      </section>

      <p className="mt-10 font-mono text-xs text-muted" aria-live="polite">
        {health.isPending && "api: checking…"}
        {health.isError && "api: unreachable"}
        {health.data && `api: ok · mode ${health.data.mode}`}
      </p>
    </div>
  );
}
