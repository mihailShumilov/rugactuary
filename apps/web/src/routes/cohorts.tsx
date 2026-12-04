import type { CohortCurve, CohortsResponse } from "@rug-actuary/core";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense, useState } from "react";
import { Card, CardTitle, EstimateTag, ModeBanner, Sticker } from "@/components/token/ui";
import { Button } from "@/components/ui/button";
import { describeCohort, fmtHours, medianOf, medianSentence, medianShort } from "@/lib/cohort-view";
import { fmtInt, fmtUtc } from "@/lib/format";
import { cohortsQuery } from "@/lib/token-api";

const SurvivalCurve = lazy(() => import("@/components/token/survival-curve"));

export const Route = createFileRoute("/cohorts")({
  loader: ({ context }) => {
    void context.queryClient.prefetchQuery(cohortsQuery());
  },
  component: CohortsPage,
});

function CohortsPage() {
  const q = useQuery(cohortsQuery());
  return (
    <>
      <ModeBanner generatedAt={q.data?.generated_at} />
      <div className="mx-auto max-w-content px-4 py-10 md:px-6 md:py-14">
        <Sticker>survival</Sticker>
        <h1 className="mt-3 text-2xl font-extrabold tracking-tight">cohorts</h1>
        <p className="mt-3 max-w-3xl text-base text-muted">
          How long do pools like these stay alive? Each cohort groups forecast rows by DEX, quote token, reserve tier
          and how old the pool was at the forecast. The curves are Kaplan-Meier estimates of the share still alive; a
          curve is drawn only once a cohort has enough resolved rows. <EstimateTag />
        </p>
        <div aria-live="polite" aria-busy={q.isPending}>
          {q.isPending && <CohortsSkeleton />}
          {q.isError && (
            <div role="alert" className="mt-8 rounded-lg border-2 bg-surface p-6">
              <p className="font-medium">Could not load the cohorts.</p>
              <p className="mt-1 text-sm text-muted">{q.error.message}. Check your connection and try again.</p>
              <Button className="mt-4" variant="outline" onClick={() => void q.refetch()}>
                Retry
              </Button>
            </div>
          )}
          {q.data && <CohortsBody data={q.data} />}
        </div>
      </div>
    </>
  );
}

function CohortsSkeleton() {
  return (
    <div className="mt-8 space-y-4" aria-hidden>
      <div className="h-48 animate-pulse rounded-lg border-2 bg-surface" />
      <div className="h-[28rem] animate-pulse rounded-lg border-2 bg-surface" />
    </div>
  );
}

function CohortsBody({ data }: { data: CohortsResponse }) {
  const shown = data.cohorts.filter((c) => c.shown);
  const [picked, setPicked] = useState<string | null>(null);
  const selected = shown.find((c) => c.key === picked) ?? shown[0] ?? null;

  if (data.cohorts.length === 0) {
    return (
      <p className="mt-8 rounded-md border-2 border-dashed border-border p-4 text-sm">
        No forecast has resolved yet, so there are no cohorts. Curves appear after the first outcomes are committed.
        Updated {fmtUtc(data.generated_at)}.
      </p>
    );
  }

  return (
    <>
      <section aria-labelledby="coh-list-title" className="mt-8">
        <h2 id="coh-list-title" className="text-lg font-extrabold tracking-tight">
          all cohorts
        </h2>
        <p className="mt-1 text-sm text-muted">
          {shown.length === 0
            ? `No cohort has ${data.min_n} resolved rows yet, so no curve is drawn. Resolved data is only days old.`
            : `${shown.length} of ${data.cohorts.length} cohorts have at least ${data.min_n} resolved rows and a curve; pick one to draw it.`}
        </p>
        <p className="mt-3 text-xs text-muted md:hidden" aria-hidden>
          Scroll sideways to see every column →
        </p>
        <section
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard-focusable (WCAG 2.1.1).
          tabIndex={0}
          aria-label="Cohorts, scrollable"
          className="mt-1 overflow-x-auto md:mt-3 rounded-lg border-2 border-border bg-surface focus-visible:outline-3 focus-visible:outline-offset-2"
        >
          <table className="w-full min-w-[640px] text-left text-sm">
            <caption className="sr-only">Cohorts with resolved rows, deaths and median time to death</caption>
            <thead className="bg-surface-2 text-xs text-muted">
              <tr>
                <th scope="col" className="px-3 py-2 font-normal">
                  Cohort
                </th>
                <th scope="col" className="px-3 py-2 text-right font-normal">
                  Rows (n)
                </th>
                <th scope="col" className="px-3 py-2 text-right font-normal">
                  Dead
                </th>
                <th scope="col" className="px-3 py-2 font-normal">
                  Median, Rug Actuary estimate
                </th>
                <th scope="col" className="px-3 py-2 font-normal">
                  Curve
                </th>
              </tr>
            </thead>
            <tbody>
              {data.cohorts.map((c) => (
                <CohortRow
                  key={c.key}
                  c={c}
                  minN={data.min_n}
                  active={selected?.key === c.key}
                  onPick={() => setPicked(c.key)}
                />
              ))}
            </tbody>
          </table>
        </section>
      </section>

      {selected ? (
        <section aria-labelledby="coh-chart-title" className="mt-8">
          <h2 id="coh-chart-title" className="sr-only">
            Selected cohort curve
          </h2>
          <p className="mb-3 max-w-3xl text-sm text-muted">{data.caption}</p>
          <Suspense fallback={<div className="h-[28rem] animate-pulse rounded-lg border-2 bg-surface" aria-hidden />}>
            <SurvivalCurve
              cohort={{ key: selected.key, dex: "", quote: "", tier: null, offset_h: 0, curve: selected }}
              title={describeCohort(selected.key).label}
              idPrefix="cohort"
              caption={null}
              takeaway={<CohortTakeaway c={selected} />}
            />
          </Suspense>
        </section>
      ) : (
        <>
          <p className="mt-8 max-w-3xl text-sm text-muted">{data.caption}</p>
          <Card className="mt-3" aria-labelledby="coh-empty-title">
            <CardTitle id="coh-empty-title">no curve yet</CardTitle>
            <p className="mt-3 rounded-md border-2 border-dashed border-border p-4 text-sm">
              Every cohort is below {data.min_n} resolved rows, the minimum for drawing a curve (protocol P1 §6).
              Showing a Kaplan-Meier curve from fewer rows would look precise and not be. The table above shows how
              close each cohort is.
            </p>
          </Card>
        </>
      )}
      <p className="mt-4 text-xs text-muted">
        Updated {fmtUtc(data.generated_at)}. Rows are forecast rows, not unique tokens.
      </p>
    </>
  );
}

function CohortTakeaway({ c }: { c: CohortCurve }) {
  const m = medianOf(c);
  return (
    <>
      {fmtInt(c.events)} of {fmtInt(c.n)} resolved rows in this cohort ended dead, followed up to{" "}
      {fmtHours(c.follow_up_h)}. {medianSentence(m)} <EstimateTag />
    </>
  );
}

function CohortRow({ c, minN, active, onPick }: { c: CohortCurve; minN: number; active: boolean; onPick: () => void }) {
  const d = describeCohort(c.key);
  return (
    <tr className="border-t align-top">
      <th scope="row" className="px-3 py-2 font-normal">
        {d.dex} · {d.quote}
        <span className="block text-xs text-muted">
          {d.tier} · {d.point}
        </span>
      </th>
      <td className="px-3 py-2 text-right font-mono">{fmtInt(c.n)}</td>
      <td className="px-3 py-2 text-right font-mono">{fmtInt(c.events)}</td>
      <td className="px-3 py-2 text-xs">{c.shown ? medianShort(medianOf(c)) : "—"}</td>
      <td className="px-3 py-2">
        {c.shown ? (
          <Button size="sm" variant={active ? "default" : "outline"} aria-pressed={active} onClick={onPick}>
            {active ? "showing" : "show curve"}
            <span className="sr-only"> for {d.label}</span>
          </Button>
        ) : (
          <span className="text-xs text-muted">
            not enough rows yet: {fmtInt(c.n)} of {minN}
          </span>
        )}
      </td>
    </tr>
  );
}
