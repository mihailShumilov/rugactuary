import type { StatusResponse } from "@rug-actuary/core";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { ModeBanner, Sticker } from "@/components/token/ui";
import { Button } from "@/components/ui/button";
import { statusQuery } from "@/lib/api";
import { fmtInt, fmtUtc, fmtUtcShort, shortHash } from "@/lib/format";

export const Route = createFileRoute("/status")({
  loader: ({ context }) => {
    void context.queryClient.prefetchQuery(statusQuery);
  },
  component: StatusPage,
});

function StatusPage() {
  const q = useQuery(statusQuery);
  return (
    <>
      <ModeBanner />
      <div className="mx-auto max-w-content px-4 py-10 md:px-6 md:py-14">
        <Sticker>ops</Sticker>
        <h1 className="mt-3 text-2xl font-extrabold tracking-tight">status</h1>
        <p className="mt-3 max-w-3xl text-base text-muted">
          what the collector and committer have done so far: batches on Solana, the active model, how many decision
          points are in each state and how many CoinGecko credits the pipeline has spent. No secrets are shown.
        </p>
        <div aria-live="polite" aria-busy={q.isPending}>
          {q.isPending && <StatusSkeleton />}
          {q.isError && (
            <div role="alert" className="mt-8 rounded-lg border-2 bg-surface p-6">
              <p className="font-medium">Could not load the status.</p>
              <p className="mt-1 text-sm text-muted">{q.error.message}. Check your connection and try again.</p>
              <Button className="mt-4" variant="outline" onClick={() => void q.refetch()}>
                Retry
              </Button>
            </div>
          )}
          {q.data && <StatusBody s={q.data} />}
        </div>
      </div>
    </>
  );
}

/** Same grid and card sizes as the loaded page, so the swap does not shift it. */
function StatusSkeleton() {
  return (
    <div className="mt-8 space-y-4" aria-hidden>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {["a", "b", "c", "d"].map((k) => (
          <div key={k} className="h-[6.5rem] animate-pulse rounded-lg border-2 bg-surface" />
        ))}
      </div>
      <div className="h-72 animate-pulse rounded-lg border-2 bg-surface" />
      <div className="h-48 animate-pulse rounded-lg border-2 bg-surface" />
    </div>
  );
}

function Stat({ label, value, title }: { label: string; value: string; title?: string | undefined }) {
  return (
    <div className="h-[6.5rem] rounded-lg border-2 bg-surface p-5 shadow-sticker-ink">
      <dt className="text-sm text-muted">{label}</dt>
      <dd className="mt-2 whitespace-nowrap font-mono text-lg leading-tight" title={title}>
        {value}
      </dd>
    </div>
  );
}

type Gate = Extract<StatusResponse["gate"], { available: true }>;

/** Credits, calls and errors per category, summed over the days the engine recorded. */
function byCategory(gate: Gate) {
  const m = new Map<string, { credits: number; calls: number; errors: number }>();
  for (const d of gate.by_day) {
    const cur = m.get(d.category) ?? { credits: 0, calls: 0, errors: 0 };
    m.set(d.category, {
      credits: cur.credits + d.credits,
      calls: cur.calls + d.calls,
      errors: cur.errors + d.errors,
    });
  }
  return [...m].map(([category, v]) => ({ category, ...v })).sort((a, b) => b.credits - a.credits);
}

function StatusBody({ s }: { s: StatusResponse }) {
  const latest = s.latest.commit?.block_time ?? null;
  const decisionTotal = s.decision_points.reduce((n, d) => n + d.n, 0);
  return (
    <>
      <section aria-labelledby="chain-title" className="mt-8">
        <h2 id="chain-title" className="sr-only">
          On-chain commitments and model
        </h2>
        <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Stat label="Commit batches" value={fmtInt(s.totals.commit_batches)} />
          <Stat label="Resolve batches" value={fmtInt(s.totals.resolve_batches)} />
          <Stat label="Committed forecasts" value={fmtInt(s.totals.committed_records)} />
          <Stat label="Resolved outcomes" value={fmtInt(s.totals.resolved_records)} />
          <Stat label="Latest commit (UTC)" value={latest ? fmtUtcShort(latest) : "none yet"} />
          <Stat
            label="Latest resolve (UTC)"
            value={s.latest.resolve?.block_time ? fmtUtcShort(s.latest.resolve.block_time) : "none yet"}
          />
          <Stat
            label="Metrics computed (UTC)"
            value={s.latest.snapshot_at ? fmtUtcShort(s.latest.snapshot_at) : "none yet"}
          />
          <Stat
            label="Active model hash"
            value={s.model_hash ? shortHash(s.model_hash) : "none"}
            title={s.model_hash ?? undefined}
          />
        </dl>
        {s.model_hash ? (
          <p className="mt-3 text-sm text-muted">
            Full hash <code className="break-all font-mono text-xs">{s.model_hash}</code> ·{" "}
            <a className="text-link underline underline-offset-2" href={`/api/models/${s.model_hash}`}>
              model file
            </a>
          </p>
        ) : null}
        {s.mode === "fixtures" ? (
          <p className="mt-3 text-sm text-muted">
            Demo timeline: dates here are the fixture clock, not today. The batch pack (this page and the track record,
            same model and counts) and the token pack (/t/… reports) are separate synthetic sets, so token reports show
            different model hashes.
          </p>
        ) : null}
        {s.totals.commit_batches === 0 ? (
          <p className="mt-3 rounded-md border-2 border-dashed border-border p-3 text-sm">
            No commit batch has been confirmed yet. The first one appears after the protocol memo.
          </p>
        ) : null}
      </section>

      <section aria-labelledby="credits-title" className="mt-8 rounded-lg border-2 bg-surface p-5">
        <h2 id="credits-title" className="text-base font-medium">
          CoinGecko credits used, by category
        </h2>
        {s.gate.available ? (
          <>
            <p className="mt-1 text-sm text-muted">
              {fmtInt(s.gate.credits_total)} credits in total over{" "}
              {fmtInt(new Set(s.gate.by_day.map((d) => d.day)).size)} recorded days, as of {fmtUtc(s.gate.as_of)}. Every
              call goes through one budget gate.
            </p>
            <section
              aria-label="Credits by category, scrollable"
              // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard-focusable (WCAG 2.1.1).
              tabIndex={0}
              className="mt-3 overflow-x-auto focus-visible:outline-3 focus-visible:outline-offset-2"
            >
              <table className="w-full min-w-[28rem] text-sm">
                <caption className="sr-only">CoinGecko credits, calls and errors by category</caption>
                <thead>
                  <tr className="text-left text-muted">
                    <th scope="col" className="py-2 pr-4 font-medium">
                      Category
                    </th>
                    <th scope="col" className="py-2 pr-4 text-right font-medium">
                      Credits
                    </th>
                    <th scope="col" className="py-2 pr-4 text-right font-medium">
                      Calls
                    </th>
                    <th scope="col" className="py-2 text-right font-medium">
                      Errors
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {byCategory(s.gate).map((r) => (
                    <tr key={r.category} className="border-t">
                      <th scope="row" className="py-2 pr-4 text-left font-mono text-xs font-normal">
                        {r.category}
                      </th>
                      <td className="py-2 pr-4 text-right font-mono tabular-nums">{fmtInt(r.credits)}</td>
                      <td className="py-2 pr-4 text-right font-mono tabular-nums">{fmtInt(r.calls)}</td>
                      <td className="py-2 text-right font-mono tabular-nums">{fmtInt(r.errors)}</td>
                    </tr>
                  ))}
                  {s.gate.by_day.length === 0 ? (
                    <tr className="border-t">
                      <td colSpan={4} className="py-3 text-muted">
                        No calls recorded yet.
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </section>
          </>
        ) : (
          <p className="mt-2 text-sm text-muted">Not available: {s.gate.reason}.</p>
        )}
      </section>

      <section aria-labelledby="points-title" className="mt-6 rounded-lg border-2 bg-surface p-5">
        <h2 id="points-title" className="text-base font-medium">
          Decision points by state
        </h2>
        <p className="mt-1 text-sm text-muted">
          A decision point is a moment (1, 6, 24 or 72 hours after a pool appears) when a forecast is attempted; skipped
          ones are listed on the track record with their reasons.
        </p>
        {s.decision_points.length === 0 ? (
          <p className="mt-3 text-sm text-muted">No decision points yet.</p>
        ) : (
          <ul className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {s.decision_points.map((d) => (
              <li
                key={d.status}
                className="flex justify-between rounded-md border-2 border-border bg-surface-2 px-3 py-2"
              >
                <span className="font-mono text-xs">{d.status}</span>
                <span className="font-mono tabular-nums">{fmtInt(d.n)}</span>
              </li>
            ))}
            <li className="flex justify-between rounded-md border-2 border-border px-3 py-2 font-bold">
              <span className="font-mono text-xs">all</span>
              <span className="font-mono tabular-nums">{fmtInt(decisionTotal)}</span>
            </li>
          </ul>
        )}
      </section>

      <p className="mt-6 font-mono text-xs text-muted">
        generated {fmtUtc(s.generated_at)} · mode {s.mode}. Counts are computed by Rug Actuary from its own stores;
        credit figures are those the collector recorded, not a CoinGecko invoice.
      </p>
    </>
  );
}
