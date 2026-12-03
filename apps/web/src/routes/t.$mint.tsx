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
import { ApiError, type OkReport, tokenQuery } from "@/lib/token-api";

const SlippageCurve = lazy(() => import("@/components/token/slippage-curve"));
const SurvivalCurve = lazy(() => import("@/components/token/survival-curve"));

export const Route = createFileRoute("/t/$mint")({ component: TokenPage });

function ChartSkeleton({ label }: { label: string }) {
  return (
    <div
      role="status"
      aria-label={label}
      className="h-[22rem] animate-pulse rounded-lg border-2 border-border bg-surface-2"
    />
  );
}

/** Same blocks and heights as the loaded page, so nothing jumps. */
function PageSkeleton() {
  return (
    <div role="status" aria-label="Loading the risk report" className="grid gap-6 lg:grid-cols-12">
      <div className="h-[26rem] animate-pulse rounded-xl border-2 border-border bg-surface-2 lg:col-span-7" />
      <div className="h-[26rem] animate-pulse rounded-xl border-2 border-border bg-surface-2 lg:col-span-5" />
      <div className="h-[22rem] animate-pulse rounded-xl border-2 border-border bg-surface-2 lg:col-span-6" />
      <div className="h-[22rem] animate-pulse rounded-xl border-2 border-border bg-surface-2 lg:col-span-6" />
    </div>
  );
}

function Notice({ title, children, tone }: { title: string; children: React.ReactNode; tone?: "alert" }) {
  return (
    <Card shadow="pink" role={tone === "alert" ? "alert" : undefined} className="max-w-2xl">
      <Sticker>{title}</Sticker>
      <div className="mt-4 space-y-3 text-base">{children}</div>
      <Button asChild className="mt-6">
        <Link to="/">check another token</Link>
      </Button>
    </Card>
  );
}

function ModeBanner({ mode, at }: { mode: OkReport["mode"]; at: number }) {
  if (mode === "fixtures")
    return <Banner>synthetic demo data: every token, number and receipt here is invented</Banner>;
  if (mode === "replay") return <Banner>replay mode: showing stored data as of {formatTime(at)}</Banner>;
  return null;
}

function TokenPage() {
  const { mint } = Route.useParams();
  const q = useQuery(tokenQuery(mint));
  const [xray, setXray] = useState(false);

  return (
    <>
      {q.data ? <ModeBanner mode={q.data.mode} at={q.data.generated_at} /> : null}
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

function Report({ report, xray }: { report: OkReport; xray: boolean }) {
  return (
    <div className="grid items-start gap-6 md:gap-8 lg:grid-cols-12">
      <div className="lg:col-span-7">
        <RiskHero report={report} xray={xray} />
      </div>
      <div className="lg:col-span-5">
        <SizingCalculator report={report} xray={xray} />
      </div>
      <div className="lg:col-span-6">
        <Suspense fallback={<ChartSkeleton label="Loading slippage chart" />}>
          <SlippageCurve report={report} />
        </Suspense>
      </div>
      <div className="lg:col-span-6">
        <DriverList drivers={report.drivers} />
      </div>
      <div className="lg:col-span-12">
        <Suspense fallback={<ChartSkeleton label="Loading cohort chart" />}>
          <SurvivalCurve cohort={report.cohort} />
        </Suspense>
      </div>
      <div className="lg:col-span-12">
        <DataXray report={report} open={xray} />
      </div>
      <div className="lg:col-span-12">
        <CommitReceipt report={report} />
      </div>
    </div>
  );
}
