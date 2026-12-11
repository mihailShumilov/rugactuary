import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { lazy, Suspense, useState } from "react";
import { CommitReceipt } from "@/components/token/commit-receipt";
import { DataXray } from "@/components/token/data-xray";
import { DriverList } from "@/components/token/driver-list";
import { FirstLook, isNoFirstLook } from "@/components/token/first-look";
import { MintSearch } from "@/components/token/mint-search";
import { RiskHero } from "@/components/token/risk-hero";
import { SizingCalculator } from "@/components/token/sizing-calculator";
import { AddressChip, Card, ModeBanner, Sticker } from "@/components/token/ui";
import { Button } from "@/components/ui/button";
import { firstLookQuery } from "@/lib/first-look-api";
import { MINT_RE } from "@/lib/mint";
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
      <NoticeCard title={title} tone={tone} className="max-w-3xl">
        {children}
      </NoticeCard>
    </div>
  );
}

function NoticeCard({
  title,
  children,
  tone,
  className,
}: {
  title: string;
  children: React.ReactNode;
  tone?: "alert" | undefined;
  className?: string;
}) {
  return (
    <Card shadow="pink" role={tone === "alert" ? "alert" : undefined} className={className ?? ""}>
      <Sticker>{title}</Sticker>
      <div className="mt-4 space-y-3 text-base">{children}</div>
      <div className="mt-6 border-t-2 border-dashed border-border pt-4">
        <MintSearch />
      </div>
      <p className="mt-4 text-sm text-muted">
        what we cover: PumpSwap and Meteora DAMM v2 pools, quoted in SOL, USDC or a tokenized stock, reserve of at least
        $25,000, 20+ trades in 6 h, forecast at 1, 6, 24 and 72 h after pool creation ·{" "}
        <Link to="/track-record" className="text-link underline underline-offset-2">
          track record
        </Link>
      </p>
    </Card>
  );
}

/**
 * No forecast (yet): the live first look (not committed) next to why there is no number. When CoinGecko has no pool
 * for the token either, or the site is in replay mode, only the notice.
 */
function NoForecastYet({ mint, title, message }: { mint: string; title: string; message: string }) {
  const fl = useQuery(firstLookQuery(mint));
  const brandNew = (
    <p className="text-sm text-muted">
      brand new? we take the first snapshot at hour 1, if the pool is in scope and our collector picked it up.
    </p>
  );
  if (fl.isError && isNoFirstLook(fl.error))
    return (
      <Notice title={title}>
        <p>{message}</p>
        {fl.error instanceof ApiError && fl.error.code === "not_found" ? (
          <p className="text-sm text-muted">CoinGecko lists no Solana pool for this token yet either.</p>
        ) : null}
        {brandNew}
      </Notice>
    );
  return (
    <div className="grid min-h-[80dvh] items-start gap-6 md:gap-8 lg:grid-cols-12">
      <div className="lg:col-span-7">
        <FirstLook mint={mint} />
      </div>
      {/* Notice first on mobile: the first-look card below it changes height as it loads (no layout shift). */}
      <div className="order-first lg:order-none lg:col-span-5">
        <NoticeCard title={title}>
          <p>{message}</p>
          {brandNew}
        </NoticeCard>
      </div>
    </div>
  );
}

/** A pool younger than the first decision point (1 h) gets the first look. */
const beforeFirstPoint = (createdAt: number) => Date.now() / 1000 - createdAt < 3600;

function TokenPage() {
  const { mint } = Route.useParams();
  const q = useQuery(tokenQuery(mint));
  const [xray, setXray] = useState(false);
  const label = q.data && "pool" in q.data ? q.data.pool : null;

  return (
    <>
      <ModeBanner />
      <div className="mx-auto max-w-content px-4 py-8 md:px-6 md:py-12">
        <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-extrabold tracking-tight md:text-2xl">
              {label?.symbol ? (
                <>
                  odds <span className="font-mono">${label.symbol}</span> dies
                </>
              ) : (
                "odds this one dies"
              )}
            </h1>
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
              {label?.name && label.name.toLowerCase() !== label.symbol?.toLowerCase() ? (
                <span className="min-w-0 max-w-full break-words font-bold text-muted">{label.name}</span>
              ) : null}
              <AddressChip address={mint} kind="token" valid={MINT_RE.test(mint)} />
            </div>
            {label?.symbol || label?.name ? (
              <p className="mt-1 text-xs text-muted">
                name and ticker are set by the token's deployer: trust the address.
              </p>
            ) : null}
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
            <NoForecastYet mint={mint} title="never seen this one" message={q.error.message} />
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
        ) : q.data.status === "no_forecast" && beforeFirstPoint(q.data.pool.created_at) ? (
          <NoForecastYet mint={mint} title="no forecast yet" message={q.data.text} />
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
