import { ESTIMATE_LABEL, formatPctInt, type LatestRow, shortAddress } from "@rug-actuary/core";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { latestQuery } from "@/lib/token-api";
import { cn } from "@/lib/utils";
import { Card, CardTitle, formatTime, riskOf, Takeaway } from "./ui";

/** Same box for a skeleton row and a loaded row, so the swap does not shift the page. */
const ROW = "min-h-[7.5rem] md:min-h-[5rem]";
const SKELETON_ROWS = 4;

const HEAD_LABEL: Record<number, string> = { 24: "24 h", 72: "72 h", 168: "7 d" };

function Row({ r }: { r: LatestRow }) {
  const name = r.symbol ?? shortAddress(r.mint);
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
          <span className="block truncate font-mono text-base font-bold" title={r.mint}>
            {name}
          </span>
          <span className="block text-sm text-muted">
            {r.dex} · {r.quote} · <time dateTime={new Date(r.t0 * 1000).toISOString()}>{when}</time>
          </span>
        </span>
        {r.p_death !== null && placeholder ? (
          <span>
            <span className="font-mono text-2xl font-extrabold tabular-nums">
              {formatPctInt(r.p_death)}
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
              {formatPctInt(r.p_death)}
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

/** Home page: the newest committed forecasts, so a first-time visitor has something to click. */
export function LatestBoard() {
  const q = useQuery(latestQuery);
  const fixtures = q.data?.mode === "fixtures";
  return (
    <section id="latest" aria-labelledby="latest-title" className="mt-16 scroll-mt-6">
      <Card shadow="cyan" aria-busy={q.isPending}>
        <CardTitle id="latest-title">latest forecasts</CardTitle>
        <Takeaway>
          {fixtures
            ? "the four demo tokens of the offline pack: two with a synthetic forecast, two showing why a token gets no number."
            : "newest committed 72 h forecasts, one per token. Each links to its full report."}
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
        ) : q.data.rows.length === 0 ? (
          <div className={cn(ROW, "mt-4 rounded-md border-2 border-dashed border-border p-4 text-sm")}>
            <p className="font-bold">no forecasts yet.</p>
            <p className="mt-1 text-muted">
              first forecasts land after the protocol memo is on Solana. Paste an address above to see whether a token
              is covered, or read the{" "}
              <Link to="/track-record" className="text-link underline underline-offset-2">
                track record
              </Link>
              .
            </p>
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

/** One line under the hero copy: the live count of committed forecasts. Height is reserved while loading. */
export function CommittedCount() {
  const q = useQuery(latestQuery);
  const data = q.data;
  const t = data?.totals;
  return (
    <p className="mt-3 min-h-12 font-mono text-sm sm:min-h-6" aria-live="polite">
      {q.isPending ? (
        <span
          aria-hidden
          className="inline-block h-4 w-64 max-w-full animate-pulse rounded-full bg-surface-2 align-middle"
        />
      ) : t ? (
        <>
          <span className="font-bold">{t.committed_forecasts.toLocaleString("en-US")}</span>{" "}
          {data?.mode === "fixtures" ? "synthetic forecasts" : "forecasts committed"} in{" "}
          {t.commit_batches.toLocaleString("en-US")} {data?.mode === "fixtures" ? "demo " : ""}
          {t.commit_batches === 1 ? "batch" : "batches"}
          {data?.mode === "fixtures" ? ", nothing on-chain" : " on Solana"}
        </>
      ) : null}
    </p>
  );
}
