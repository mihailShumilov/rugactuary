import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { lazy, Suspense, useState } from "react";
import { CommitReceipt } from "@/components/token/commit-receipt";
import { DataXray } from "@/components/token/data-xray";
import { DriverList } from "@/components/token/driver-list";
import { RiskHero } from "@/components/token/risk-hero";
import { SizingCalculator } from "@/components/token/sizing-calculator";
import { AddressChip, Banner, Card, formatTime, Sticker } from "@/components/token/ui";
import { Button } from "@/components/ui/button";
import { fetchHealth } from "@/lib/api";
import { ApiError, type OkReport, tokenQuery } from "@/lib/token-api";

const SlippageCurve = lazy(() => import("@/components/token/slippage-curve"));
const SurvivalCurve = lazy(() => import("@/components/token/survival-curve"));

export const Route = createFileRoute("/t/$mint")({ component: TokenPage });

/** Same radius as `Card`, so loading and loaded blocks match. */
const SKELETON = "animate-pulse rounded-lg border-2 border-border bg-surface-2 md:rounded-xl";

/** `size` carries the measured height of the loaded chart card, so the swap does not shift the page. */
function ChartSkeleton({ label, size }: { label: string; size: string }) {
  return <div role="status" aria-label={label} className={`${SKELETON} ${size}`} />;
}

/** Hero-shaped until the status is known, in a box as tall as the shortest final page (no footer jump). */
function PageSkeleton() {
  return (
    <div className="min-h-[80dvh]">
      <div role="status" aria-label="Loading the risk report" className={`${SKELETON} h-[30rem] max-w-3xl`} />
    </div>
  );
}

function Notice({ title, children, tone }: { title: string; children: React.ReactNode; tone?: "alert" }) {
  return (
    <div className="min-h-[80dvh]">
      <Card shadow="pink" role={tone === "alert" ? "alert" : undefined} className="min-h-[30rem] max-w-3xl">
        <Sticker>{title}</Sticker>
        <div className="mt-4 space-y-3 text-base">{children}</div>
        <Button asChild className="mt-6">
          <Link to="/">check another token</Link>
        </Button>
      </Card>
    </div>
  );
}

/** Mode comes from /api/health, not from the report, so the banner (and its reserved height) is known early. */
function ModeBanner({ generatedAt }: { generatedAt: number | undefined }) {
  const health = useQuery({ queryKey: ["health"], queryFn: fetchHealth });
  if (health.isPending) return <div aria-hidden className="h-10" />;
  const mode = health.data?.mode;
  if (mode === "fixtures") return <Banner>synthetic demo data · every number here is invented</Banner>;
  if (mode === "replay")
    return <Banner>replay mode · stored data{generatedAt ? ` as of ${formatTime(generatedAt)}` : ""}</Banner>;
  return null;
}

function TokenPage() {
  const { mint } = Route.useParams();
  const q = useQuery(tokenQuery(mint));
  const [xray, setXray] = useState(false);

  return (
    <>
      <ModeBanner generatedAt={q.data?.generated_at} />
      <div className="mx-auto max-w-content px-4 py-8 md:px-6 md:py-12">
        <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-extrabold tracking-tight md:text-2xl">is this one gonna rug?</h1>
            <div className="mt-2">
              <AddressChip address={mint} kind="token" />
            </div>
          </div>
          {q.data?.status === "ok" ? (
            <label className="flex cursor-pointer items-center gap-2 rounded-full border-2 border-border bg-surface px-4 py-2 text-sm font-bold">
              <input
                type="checkbox"
                checked={xray}
                onChange={(e) => setXray(e.target.checked)}
                className="size-4 accent-accent"
              />
              data x-ray
            </label>
          ) : null}
        </div>

        {q.isPending ? (
          <PageSkeleton />
        ) : q.isError ? (
          q.error instanceof ApiError && q.error.code === "unknown_token" ? (
            <Notice title="never seen this one">
              <p>{q.error.message}</p>
              <p className="text-sm text-muted">
                If the token is brand new, check back after its first hour: that's when we take the first snapshot.
              </p>
            </Notice>
          ) : q.error instanceof ApiError && q.error.status === 400 ? (
            <Notice title="bad address">
              <p>{q.error.message}</p>
            </Notice>
          ) : (
            <Notice title="something broke" tone="alert">
              <p>We couldn't load this report. {q.error.message}</p>
              <Button type="button" variant="outline" onClick={() => void q.refetch()}>
                try again
              </Button>
            </Notice>
          )
        ) : q.data.status === "out_of_scope" ? (
          <Notice title="out of scope">
            <p>{q.data.text}.</p>
            <p className="text-sm text-muted">We show no number for tokens outside the model's scope.</p>
          </Notice>
        ) : q.data.status === "no_forecast" ? (
          <Notice title="no forecast yet">
            <p>{q.data.text}</p>
          </Notice>
        ) : (
          <Report report={q.data} xray={xray} />
        )}
      </div>
    </>
  );
}

/** Two columns from lg (hero + flags | sizing + slippage), so neither column leaves a dead gap; mobile reads in `order`. */
function Report({ report, xray }: { report: OkReport; xray: boolean }) {
  // Base-rate / insufficient models have a short red-flags card: the graveyard fills the left column instead of a gap.
  const compact = report.drivers.kind !== "features";
  const survival = (
    <Suspense fallback={<ChartSkeleton label="Loading cohort chart" size="h-[33.5rem] md:h-[29.5rem]" />}>
      <SurvivalCurve cohort={report.cohort} />
    </Suspense>
  );
  return (
    <div className="grid items-start gap-6 md:gap-8 lg:grid-cols-12">
      <div className="contents lg:col-span-7 lg:flex lg:flex-col lg:gap-8">
        <div className="order-1">
          <RiskHero report={report} xray={xray} />
        </div>
        <div className="order-4">
          <DriverList drivers={report.drivers} />
        </div>
        {compact ? <div className="order-5">{survival}</div> : null}
      </div>
      <div className="contents lg:col-span-5 lg:flex lg:flex-col lg:gap-8">
        <div className="order-2">
          <SizingCalculator report={report} xray={xray} />
        </div>
        <div className="order-3">
          <Suspense fallback={<ChartSkeleton label="Loading slippage chart" size="h-[31.25rem]" />}>
            <SlippageCurve report={report} />
          </Suspense>
        </div>
      </div>
      {compact ? null : <div className="order-5 lg:col-span-12">{survival}</div>}
      <div className="order-6 lg:col-span-12">
        <DataXray report={report} open={xray} />
      </div>
      <div className="order-7 lg:col-span-12">
        <CommitReceipt report={report} />
      </div>
    </div>
  );
}
