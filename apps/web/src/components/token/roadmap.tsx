import type { TrackRecord } from "@rug-actuary/core";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Check, ExternalLink } from "lucide-react";
import type { ReactNode } from "react";
import { trackRecordQuery } from "@/lib/api";
import { fmtInt, fmtUtc } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Card, CardTitle, Takeaway } from "./ui";

type Step = { key: string; title: string; done: boolean; detail: ReactNode };

function Tx({ url, label }: { url: string | null; label: string }) {
  if (!url) return null;
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className="ml-2 inline-flex items-center gap-1 whitespace-nowrap text-link underline underline-offset-2"
    >
      {label}
      <span className="sr-only"> (opens in a new tab)</span>
      <ExternalLink aria-hidden className="size-3" />
    </a>
  );
}

/** The four milestones of the pipeline, from the track record the API already serves. Honest: no dates but ours. */
export function stepsOf(d: TrackRecord): Step[] {
  const t = d.totals;
  return [
    {
      key: "protocol",
      title: "protocol memo",
      done: d.protocol !== null,
      detail: d.protocol ? (
        <>
          rules P1 committed {fmtUtc(d.protocol.block_time)}
          <Tx url={d.protocol.explorer_url} label="Solscan" />
        </>
      ) : (
        "the pre-registered rules go on-chain before any forecast"
      ),
    },
    {
      key: "commit",
      title: "first commit batch",
      done: t.commit_batches > 0,
      detail:
        t.commit_batches > 0 ? (
          <>
            {fmtInt(t.committed_records)} forecasts in {fmtInt(t.commit_batches)}{" "}
            {t.commit_batches === 1 ? "batch" : "batches"}
            <Tx url={d.latest_commit?.explorer_url ?? null} label="latest" />
          </>
        ) : (
          "forecasts are hashed into a batch and its root written in a Memo"
        ),
    },
    {
      key: "outcomes",
      title: "first outcomes",
      done: t.resolved_records > 0,
      detail:
        t.resolved_records > 0
          ? `${fmtInt(t.resolved_records)} forecasts resolved`
          : "24 h after a commit, outcomes are resolved and committed too",
    },
    {
      key: "confirmatory",
      title: "confirmatory test",
      done: d.confirmatory.result !== null,
      detail:
        d.confirmatory.result !== null
          ? "stored once, result on the track record"
          : `runs once, ${fmtUtc(d.confirmatory.analysis_at)}`,
    },
  ];
}

/** Compact "what happens next" list: done / next / later per step. Replaces empty boards and zero counters. */
export function Roadmap({ title = "what happens next", takeaway }: { title?: string; takeaway?: string }) {
  const q = useQuery(trackRecordQuery);
  const steps = q.data ? stepsOf(q.data) : [];
  const next = steps.findIndex((s) => !s.done);
  return (
    <section aria-labelledby="roadmap-title" className="scroll-mt-6">
      <Card shadow="cyan" aria-busy={q.isPending}>
        <CardTitle id="roadmap-title">{title}</CardTitle>
        {takeaway ? <Takeaway>{takeaway}</Takeaway> : null}
        {q.isPending ? (
          <div
            role="status"
            aria-label="Loading progress"
            className="mt-4 h-[22rem] animate-pulse rounded-md bg-surface-2 lg:h-[7.5rem]"
          />
        ) : q.isError ? (
          <p role="alert" className="mt-4 text-sm">
            couldn't load the progress.{" "}
            <button type="button" className="text-link underline underline-offset-2" onClick={() => void q.refetch()}>
              try again
            </button>
          </p>
        ) : (
          <ol className="mt-4 grid gap-3 lg:grid-cols-4">
            {steps.map((s, i) => {
              const state = s.done ? "done" : i === next ? "next" : "later";
              return (
                <li
                  key={s.key}
                  aria-current={state === "next" ? "step" : undefined}
                  className={cn(
                    "flex gap-3 rounded-md border-2 p-3 text-sm",
                    state === "later" ? "border-dashed border-border" : "border-border bg-surface-2",
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "mt-0.5 grid size-6 shrink-0 place-items-center rounded-full border-2 border-border font-mono text-xs font-bold",
                      state === "done" && "bg-accent text-accent-contrast",
                      state === "next" && "bg-sticker-yellow text-ink",
                    )}
                  >
                    {s.done ? <Check className="size-3.5" /> : i + 1}
                  </span>
                  <span className="min-w-0">
                    <span className="block font-bold">
                      {s.title}
                      <span className="ml-2 font-mono text-xs font-normal text-muted">
                        {state === "done" ? "done" : state === "next" ? "next" : "later"}
                      </span>
                    </span>
                    <span className="mt-0.5 block text-muted">{s.detail}</span>
                  </span>
                </li>
              );
            })}
          </ol>
        )}
      </Card>
    </section>
  );
}

/** One line for pages that are not the track record: the next milestone, then the one after, and where to read more. */
export function RoadmapLine() {
  const q = useQuery(trackRecordQuery);
  const steps = q.data ? stepsOf(q.data) : [];
  const next = steps.findIndex((s) => !s.done);
  const after = next >= 0 ? steps[next + 1] : undefined;
  return (
    <p className="min-h-6 text-sm" aria-live="polite">
      {q.isPending ? (
        <span
          aria-hidden
          className="inline-block h-4 w-72 max-w-full animate-pulse rounded-full bg-surface-2 align-middle"
        />
      ) : q.isError || next < 0 ? null : (
        <>
          <span className="font-bold">next:</span> {steps[next]?.title}
          {after ? `, then ${after.title}` : ""} ·{" "}
          <Link to="/track-record" className="text-link underline underline-offset-2">
            see the track record →
          </Link>
        </>
      )}
    </p>
  );
}
