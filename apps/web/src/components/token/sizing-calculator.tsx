import { ESTIMATE_LABEL, formatPct1, formatUsd, MAX_BUDGET_USD } from "@rug-actuary/core";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { CappedBuy } from "@/components/wallet/capped-buy";
import { type OkReport, sizeQuery } from "@/lib/token-api";
import { ShareCardPreview } from "./share-card";
import { Card, CardTitle, InfoPop } from "./ui";

const PRESETS = [10, 25, 50] as const;
const usd2 = (x: number) => (x >= 10_000 ? formatUsd(x) : `$${x.toFixed(2)}`);

function shareUrl(report: OkReport): string {
  const h = report.heads.find((x) => x.h === report.primary_h);
  const pct = h ? `${Math.round(h.p_death * 100)}%` : "?";
  const text = `${pct} chance this token is ${h?.end_state ?? "dead"} (Rug Actuary estimate, not financial advice)`;
  return `https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(`${window.location.origin}/t/${report.mint}`)}`;
}

/** "how much should I ape?" Budget in, S* out, EL always next to the tail loss. */
export function SizingCalculator({ report, xray }: { report: OkReport; xray: boolean }) {
  const inputId = useId();
  const [draft, setDraft] = useState(String(report.sizing.budget_usd));
  const [budget, setBudget] = useState(report.sizing.budget_usd);
  const valid = Number(draft) >= 1 && Number(draft) <= MAX_BUDGET_USD;
  const q = useQuery({
    ...sizeQuery(report.mint, budget),
    ...(budget === report.sizing.budget_usd ? { initialData: report.sizing } : {}),
  });
  const s = q.data;

  const apply = (n: number) => {
    setDraft(String(n));
    setBudget(n);
  };

  return (
    <Card shadow="cyan" aria-labelledby="size-title">
      <CardTitle id="size-title">how much should I ape?</CardTitle>
      <form
        className="mt-4 flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) setBudget(Number(draft));
        }}
      >
        <div className="grow">
          <label htmlFor={inputId} className="text-sm font-bold">
            risk budget (usd I can lose)
          </label>
          <input
            id={inputId}
            inputMode="decimal"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            aria-invalid={!valid}
            aria-describedby={`${inputId}-hint`}
            className="mt-1 h-12 w-full rounded-md border-2 border-border bg-surface px-4 font-mono text-base"
          />
          <p id={`${inputId}-hint`} className="mt-1 text-xs text-muted">
            between $1 and {formatUsd(MAX_BUDGET_USD)}
          </p>
        </div>
        <Button type="submit" size="lg" disabled={!valid}>
          size it
        </Button>
      </form>
      <div className="mt-3 flex flex-wrap gap-2">
        {PRESETS.map((n) => (
          <Button key={n} type="button" variant="secondary" size="sm" onClick={() => apply(n)}>
            ${n}
          </Button>
        ))}
      </div>

      <div aria-live="polite" className="mt-6">
        {q.isError ? (
          <p role="alert">couldn't size that budget. {q.error.message} Try again.</p>
        ) : !s ? (
          <div role="status" aria-label="Sizing loading" className="h-40 animate-pulse rounded-md bg-surface-2" />
        ) : s.available ? (
          <div>
            <dl className="grid gap-4 sm:grid-cols-3">
              <div>
                <dt className="text-sm text-muted">max size</dt>
                <dd className="font-mono text-xl font-medium">
                  {usd2(s.s_star)}
                  <span className="ml-2 align-middle">
                    <InfoPop label="Max size (S*)">
                      <p>
                        Largest position whose expected loss stays within your budget, capped at {usd2(s.s_cap)} (2% of
                        the pool).
                      </p>
                      <p>Reserve at t0: {formatUsd(s.reserve_t0)} (CoinGecko pools/multi snapshot).</p>
                    </InfoPop>
                  </span>
                </dd>
              </div>
              <div>
                <dt className="text-sm text-muted">expected loss</dt>
                <dd className="font-mono text-xl font-medium">{usd2(s.el_at_s_star)}</dd>
              </div>
              <div>
                <dt className="text-sm text-muted">if it dies you lose ≈</dt>
                <dd className="font-mono text-xl font-medium">{usd2(s.tail_at_s_star)}</dd>
              </div>
            </dl>
            <p className="mt-3 text-sm">
              Expected loss {usd2(s.el_at_s_star)} · If it dies you lose ≈ {usd2(s.tail_at_s_star)} ({ESTIMATE_LABEL})
            </p>
            <ul className="mt-3 list-disc space-y-1 pl-5 text-xs text-muted">
              <li>
                {s.method}: slippage from the pool reserve, fee {formatPct1(s.fee)}
                {s.fee_assumed ? " (assumed: the pool's fee is not in our data)" : ""}. Exit priced {s.exit_at_death}{" "}
                when it dies.
              </li>
              <li>Probability used: the {s.head} h head.</li>
              {s.s_star === 0 ? <li>No size fits this budget, so the answer is $0.</li> : null}
              {s.losses_adjusted ? (
                <li>Loss estimates were adjusted so the loss given death is never below a survivor's loss.</li>
              ) : null}
            </ul>
            {/* Stable slot for the capped buy (ADR 008): the lazy wallet panel, or a disabled button when S* is $0. */}
            <div data-slot="buy" className="mt-5 border-t-2 border-dashed border-border pt-4">
              {s.s_star > 0 ? (
                <CappedBuy mint={report.mint} budgetUsd={budget} expectedSStar={s.s_star} variant="inline" />
              ) : (
                <Button type="button" disabled title="No size fits this budget, so no capped buy">
                  ape (capped), no size fits
                </Button>
              )}
            </div>
            <div className="mt-5 flex flex-col items-stretch gap-5 sm:flex-row sm:flex-wrap sm:items-center">
              <Button asChild variant="outline">
                <a href={shareUrl(report)} target="_blank" rel="noreferrer">
                  share my odds card on X
                </a>
              </Button>
              <ShareCardPreview report={report} />
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <p className="rounded-md border-2 border-dashed border-border p-4 text-sm">{s.reason}</p>
            <Button type="button" disabled title="No max size, so no capped buy">
              ape (capped), unavailable
            </Button>
          </div>
        )}
      </div>
      {xray ? (
        <p className="mt-4 rounded-md border-2 border-dashed border-border p-2 font-mono text-xs text-muted">
          x-ray: sizing is computed by core sizeFromPrediction from the committed p of the {report.model.loss_head} h
          head, the model's loss tables ({report.model.hash.slice(0, 12)}…) and the reserve at t0.
        </p>
      ) : null}
    </Card>
  );
}
