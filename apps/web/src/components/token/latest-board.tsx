import { ESTIMATE_LABEL, formatPctInt, formatPDeath, type LatestRow, shortAddress } from "@rug-actuary/core";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { buyableQuery, latestQuery } from "@/lib/token-api";
import { cn } from "@/lib/utils";
import { RoadmapLine } from "./roadmap";
import { Card, CardTitle, formatTime, riskOf, Takeaway } from "./ui";

/** Same box for a skeleton row and a loaded row, so the swap does not shift the page. */
const ROW = "min-h-[7.5rem] md:min-h-[5rem]";
const SKELETON_ROWS = 4;

const HEAD_LABEL: Record<number, string> = { 24: "24 h", 72: "72 h", 168: "7 d" };

function Row({ r }: { r: LatestRow }) {
  const placeholder = r.p_death !== null && r.placeholder !== null;
  const risk = r.p_death === null || placeholder ? null : riskOf(r.p_death);
  const when = formatTime(r.t0);
  return (
    <li>
      <Link
        to="/t/$mint"
        params={{ mint: r.mint }}
        className={cn(
          ROW,
          "grid items-center gap-x-6 gap-y-2 rounded-md border-2 border-border bg-surface-2 p-3 hover:bg-surface md:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1fr)]",
        )}
      >
        <span className="min-w-0">
          <span className="block truncate text-base" title={r.mint}>
            <span className="font-mono font-bold">{r.symbol ? `$${r.symbol}` : shortAddress(r.mint)}</span>
            {r.name && r.name.toLowerCase() !== r.symbol?.toLowerCase() ? (
              <span className="ml-2 text-sm font-bold text-muted" title={r.name}>
                {r.name}
              </span>
            ) : null}
          </span>
          <span className="flex flex-wrap gap-x-1.5 text-sm text-muted">
            {r.symbol ? <span className="whitespace-nowrap font-mono">{shortAddress(r.mint)} ·</span> : null}
            <span className="whitespace-nowrap">
              {r.dex} · {r.quote} ·
            </span>
            <time className="whitespace-nowrap" dateTime={new Date(r.t0 * 1000).toISOString()}>
              {when}
            </time>
          </span>
        </span>
        {r.p_death !== null && placeholder ? (
          <span>
            <span className="font-mono text-2xl font-extrabold tabular-nums">
              {formatPDeath(r.p_death)}
              <span className="sr-only"> base-rate placeholder, not a {r.h} h estimate</span>
            </span>{" "}
            <span aria-hidden className="text-sm text-muted">
              (24 h base rate)
            </span>
            <span className="mt-1 block">
              <span className="inline-block rounded-full border-2 border-border px-2 py-0.5 text-xs font-bold">
                base-rate placeholder
              </span>
            </span>
          </span>
        ) : r.p_death !== null && risk ? (
          <span>
            <span className="font-mono text-2xl font-extrabold tabular-nums">
              {formatPDeath(r.p_death)}
              <span className="sr-only"> chance it is dead at hour {r.h}</span>
            </span>{" "}
            <span aria-hidden className="text-sm text-muted">
              dead within {HEAD_LABEL[r.h] ?? `${r.h} h`}
            </span>
            <span className="block text-sm font-bold">{risk.word}</span>
          </span>
        ) : (
          <span className="text-sm text-muted">{r.note ?? "no forecast yet"}</span>
        )}
        <span className="font-mono text-xs text-muted">
          {r.p_death !== null ? <>{ESTIMATE_LABEL} · </> : null}
          {r.model_short ? `model ${r.model_short}` : "no model"}
          <span className="block">{r.batch_status === "confirmed" ? `batch ${r.batch_id}` : "not committed"}</span>
        </span>
      </Link>
    </li>
  );
}

function Skeleton() {
  return (
    <ul aria-hidden className="mt-4 space-y-3">
      {Array.from({ length: SKELETON_ROWS }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder rows
        <li key={i} className={cn(ROW, "animate-pulse rounded-md border-2 border-border bg-surface-2")} />
      ))}
    </ul>
  );
}

/**
 * Home page, below the hero: the newest committed forecasts once there are any; until then ONE compact "what happens
 * next" list instead of an empty board. Height is reserved while loading.
 */
export function HomeBoard() {
  const q = useQuery(latestQuery);
  if (!q.isPending && !q.isError && q.data.rows.length === 0) return <RoadmapLine />;
  const data = q.data;
  const fixtures = data?.mode === "fixtures";
  const t = data?.totals;
  return (
    <section id="latest" aria-labelledby="latest-title" className="scroll-mt-6">
      <Card shadow="cyan" aria-busy={q.isPending}>
        <CardTitle id="latest-title">latest forecasts</CardTitle>
        <Takeaway>
          {fixtures
            ? `the four demo tokens of the offline pack: two with a synthetic forecast, two showing why a token gets no number. ${t?.committed_forecasts ?? 0} synthetic forecasts in ${t?.commit_batches ?? 0} demo batches, nothing on-chain.`
            : t
              ? `newest committed forecasts, one per token (72 h, or 24 h while the model's 72 h head is a placeholder); each links to its report. ${t.committed_forecasts.toLocaleString("en-US")} forecasts committed in ${t.commit_batches.toLocaleString("en-US")} ${t.commit_batches === 1 ? "batch" : "batches"} on Solana so far.`
              : "newest committed forecasts, one per token. Each links to its full report."}
        </Takeaway>
        {q.isPending ? (
          <div role="status" aria-label="Loading latest forecasts">
            <Skeleton />
          </div>
        ) : q.isError ? (
          <div role="alert" className={cn(ROW, "mt-4 rounded-md border-2 border-dashed border-border p-4 text-sm")}>
            <p className="font-bold">couldn't load the latest forecasts.</p>
            <p className="mt-1 text-muted">Check your connection, then try again.</p>
            <Button type="button" variant="outline" className="mt-3" onClick={() => void q.refetch()}>
              try again
            </Button>
          </div>
        ) : (
          <ul className="mt-4 space-y-3">
            {q.data.rows.map((r) => (
              <Row key={r.mint} r={r} />
            ))}
          </ul>
        )}
      </Card>
    </section>
  );
}

/**
 * Home page: the short list of tokens where a capped buy can be offered right now (loss-head estimate below the buy
 * block, younger than the staleness limit). Hidden while loading, in fixtures mode and when the request fails; an empty list says
 * so, because "nothing is under the block" is itself the usual answer.
 */
export function BuyableBoard() {
  const q = useQuery(buyableQuery);
  // Rendered below the board and only once loaded, so it never shifts content above it (CLS).
  if (q.isPending || q.isError || q.data.mode === "fixtures") return null;
  const d = q.data;
  const block = formatPctInt(d.max_p);
  const hours = Math.round(d.max_age_s / 3600);
  return (
    <section id="buyable" aria-labelledby="buyable-title" className="scroll-mt-6">
      <Card shadow="cyan">
        <CardTitle id="buyable-title">where a capped buy is possible now</CardTitle>
        <Takeaway>
          {`at or above ${block} chance of death we offer no buy, and most new tokens are above it. These are the newest forecasts under ${block}, made in the last ${hours} h. The token page still checks the live price, the size cap and the loss you set before it builds anything.`}
        </Takeaway>
        {d.rows.length > 0 ? (
          <ul className="mt-4 space-y-3">
            {d.rows.map((r) => (
              <Row key={r.mint} r={r} />
            ))}
          </ul>
        ) : (
          <p className={cn(ROW, "mt-4 rounded-md border-2 border-dashed border-border p-4 text-sm")}>
            {`no forecast under ${block} in the last ${hours} h, so no capped buy is offered anywhere right now.`}
          </p>
        )}
      </Card>
    </section>
  );
}
