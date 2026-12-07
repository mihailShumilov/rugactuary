import {
  type BatchSummary,
  confirmatoryHeadLabel,
  distinctStated,
  MIN_DISTINCT_FOR_DIAGRAM,
  MIN_SAMPLE,
  skipShortLabel,
  type TrackRecord,
  type TrackRecordCell,
  type TrackRecordHead,
  type ValidationEntry,
} from "@rug-actuary/core";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { ExternalLink } from "lucide-react";
import type { ReactNode } from "react";
import { CopyCommand } from "@/components/copy-command";
import { Reliability, reliabilityTakeaway } from "@/components/reliability-diagram";
import { Roadmap } from "@/components/token/roadmap";
import { ModeBanner } from "@/components/token/ui";
import { Button } from "@/components/ui/button";
import { batchesQuery, trackRecordQuery } from "@/lib/api";
import {
  fmtDelta,
  fmtDeltaEstimate,
  fmtEstimate,
  fmtInt,
  fmtInterval,
  fmtScore,
  fmtUtc,
  fmtUtcShort,
  shortHash,
} from "@/lib/format";

export const Route = createFileRoute("/track-record")({
  loader: ({ context }) => {
    void context.queryClient.prefetchQuery(trackRecordQuery);
  },
  component: TrackRecordPage,
});

function TrackRecordPage() {
  const tr = useQuery(trackRecordQuery);
  return (
    <>
      <ModeBanner />
      <div className="mx-auto max-w-content px-4 py-10 md:px-6 md:py-14">
        <span className="sticker-settle inline-block -rotate-3 rounded-md border-2 border-sticker-ink bg-sticker-yellow px-3 py-1 font-mono text-xs font-extrabold uppercase tracking-widest text-ink">
          Proof
        </span>
        <h1 className="mt-3 text-2xl font-extrabold tracking-tight">track record</h1>
        <p className="mt-3 max-w-3xl text-base text-muted">
          Every forecast is committed on Solana before its outcome can be known. This page lists the commitments, the
          outcomes and the scores of the committed probabilities as they resolve, under the pre-registered protocol P1.
          Calibration is shown per head once enough outcomes exist.
        </p>

        <div aria-live="polite" aria-busy={tr.isPending}>
          {tr.isPending && <PageSkeleton />}
          {tr.isError && (
            <div role="alert" className="mt-8 rounded-lg border-2 bg-surface p-6">
              <p className="font-medium">Could not load the track record.</p>
              <p className="mt-1 text-sm text-muted">{tr.error.message}. Check your connection and try again.</p>
              <Button className="mt-4" variant="outline" onClick={() => void tr.refetch()}>
                Retry
              </Button>
            </div>
          )}
          {tr.data && <TrackRecordBody data={tr.data} />}
        </div>
      </div>
    </>
  );
}

function PageSkeleton() {
  return (
    <div className="mt-8 space-y-4" aria-hidden>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {["a", "b", "c", "d"].map((k) => (
          <div key={k} className="h-24 animate-pulse rounded-lg border-2 bg-surface" />
        ))}
      </div>
      <div className="h-40 animate-pulse rounded-lg border-2 bg-surface" />
      <div className="h-96 animate-pulse rounded-lg border-2 bg-surface" />
    </div>
  );
}

function TrackRecordBody({ data }: { data: TrackRecord }) {
  const base = data.verify.base_url ?? window.location.origin;
  const committerFlag = data.verify.committer ? ` --committer ${data.verify.committer}` : "";
  return (
    <>
      {data.mode === "fixtures" && (
        <p role="note" className="mt-6 rounded-md border border-risk-mid bg-surface p-3 text-sm">
          <span className="font-medium">Synthetic fixture data.</span> This is the offline demo: these are not real
          forecasts and the transactions are not on-chain.
        </p>
      )}
      {data.mode === "replay" && (
        <p role="note" className="mt-6 rounded-md border border-risk-mid bg-surface p-3 text-sm">
          <span className="font-medium">Replay mode.</span> Collection stopped
          {data.frozen_at !== null ? ` at ${fmtUtc(data.frozen_at)}` : ""}: this page shows the stored record as of
          then, and nothing after that time is forecast or resolved.
        </p>
      )}

      {data.empty ? (
        <>
          <div className="mt-8">
            <Roadmap />
          </div>
          <section className={data.protocol ? "mt-6 grid items-start gap-4 lg:grid-cols-2" : "mt-6"}>
            {data.protocol ? <ProtocolCard protocol={data.protocol} /> : null}
            <ConfirmatorySection data={data} />
          </section>
          {data.scope_unknown.length + data.out_of_scope.length > 0 ? <SkipsSection data={data} /> : null}
        </>
      ) : (
        <TrackRecordFull data={data} base={base} committerFlag={committerFlag} />
      )}
    </>
  );
}

function TrackRecordFull({ data, base, committerFlag }: { data: TrackRecord; base: string; committerFlag: string }) {
  const withRows = data.heads.filter((h) => h.pooled.sample !== "no_data" || h.by_model.length > 0);
  const without = data.heads.filter((h) => !withRows.includes(h));
  return (
    <>
      <section aria-labelledby="summary-title" className="mt-8">
        <h2 id="summary-title" className="sr-only">
          Summary
        </h2>
        <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Stat label="Commit batches on Solana" value={fmtInt(data.totals.commit_batches)} />
          <Stat label="Committed forecasts" value={fmtInt(data.totals.committed_records)} />
          <Stat label="Resolved forecasts" value={fmtInt(data.totals.resolved_records)} />
          <Stat
            label="Latest commit (UTC)"
            value={data.latest_commit?.block_time ? fmtUtcShort(data.latest_commit.block_time) : "—"}
            extra={data.latest_commit?.explorer_url ? <TxLink batch={data.latest_commit} /> : null}
          />
        </dl>
      </section>

      <section className="mt-6 grid gap-4 lg:grid-cols-2">
        <ProtocolCard protocol={data.protocol} />
        <div className="rounded-lg border-2 border-border bg-surface p-5 shadow-sticker-ink">
          <h2 className="text-base font-extrabold tracking-tight">Verify it yourself</h2>
          <p className="mt-1 text-sm text-muted">
            The open-source verifier downloads the public batch file, recomputes the Merkle root and compares it with
            the Memo read from the chain through your own RPC.
          </p>
          <div className="mt-3">
            {data.mode === "fixtures" ? (
              <p className="text-sm text-muted">
                Not available in the synthetic demo: nothing here was committed on Solana, so the verifier would find no
                memo to compare. In live mode this card shows the command for the latest batch.
              </p>
            ) : data.latest_commit ? (
              <CopyCommand
                label="verify command"
                command={`pnpm verify batch ${data.latest_commit.batch_id} --base-url ${base}${committerFlag}`}
              />
            ) : (
              <p className="text-sm text-muted">Available after the first commit batch.</p>
            )}
          </div>
        </div>
      </section>

      <div className="mt-6">
        <ConfirmatorySection data={data} />
      </div>

      {withRows.map((head) => (
        <HeadSection key={head.h} head={head} />
      ))}
      {without.length > 0 ? (
        <section aria-labelledby="pending-heads-title" className="mt-12">
          <h2 id="pending-heads-title" className="text-lg font-extrabold tracking-tight">
            Heads without outcomes yet
          </h2>
          <ul className="mt-3 grid gap-3 md:grid-cols-3">
            {without.map((head) => (
              <li key={head.h} className="rounded-lg border-2 border-border bg-surface p-4 shadow-sticker-ink">
                <p className="font-bold">P({head.label})</p>
                <p className="mt-1 text-sm text-muted">
                  No forecast for this head has resolved yet; outcomes are committed when each window closes.
                </p>
                {head.caveat && <p className="mt-2 text-xs text-risk-mid">{head.caveat}</p>}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {data.validation.length > 0 ? <ValidationSection entries={data.validation} /> : null}
      <SkipsSection data={data} />
      <BatchesSection />
    </>
  );
}

function Stat({ label, value, extra }: { label: string; value: string; extra?: ReactNode }) {
  return (
    <div className="h-auto rounded-lg border-2 bg-surface p-5 shadow-sticker-ink">
      <dt className="text-sm text-muted">{label}</dt>
      <dd className="mt-2 whitespace-nowrap font-mono text-lg leading-tight">{value}</dd>
      {extra && <dd className="mt-2 text-sm">{extra}</dd>}
    </div>
  );
}

function TxLink({ batch }: { batch: BatchSummary }) {
  if (!batch.explorer_url) return <span className="text-muted">—</span>;
  return (
    <a
      href={batch.explorer_url}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1 text-link underline underline-offset-2"
    >
      Solscan
      <span className="sr-only"> transaction for batch {batch.batch_id} (opens in a new tab)</span>
      <ExternalLink aria-hidden className="size-3" />
    </a>
  );
}

function ProtocolCard({ protocol }: { protocol: BatchSummary | null }) {
  return (
    <div className="rounded-lg border-2 border-border bg-surface p-5 shadow-sticker-ink">
      <h2 className="text-base font-extrabold tracking-tight">Protocol P1 commitment</h2>
      {protocol ? (
        <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
          <dt className="text-muted">sha256</dt>
          <dd className="font-mono text-xs break-all">{protocol.protocol_hash ?? "—"}</dd>
          <dt className="text-muted">Model at commit</dt>
          <dd className="font-mono text-xs" title={protocol.model_hash ?? undefined}>
            {shortHash(protocol.model_hash)}
          </dd>
          <dt className="text-muted">Committed</dt>
          <dd className="font-mono text-xs">{fmtUtc(protocol.block_time)}</dd>
          <dt className="text-muted">Memo</dt>
          <dd className="font-mono text-xs break-all">{protocol.memo}</dd>
          <dt className="text-muted">Transaction</dt>
          <dd>
            <TxLink batch={protocol} />
          </dd>
        </dl>
      ) : (
        <p className="mt-2 text-sm text-muted">The protocol memo has not been committed yet.</p>
      )}
    </div>
  );
}

const sampleCopy = (c: TrackRecordCell) =>
  `${fmtInt(c.counts.resolved)} resolved (${fmtInt(c.counts.dead)} deaths, ${fmtInt(c.counts.alive)} survivals) from ${fmtInt(c.counts.pools)} pools`;

function SampleBadge({ cell }: { cell: TrackRecordCell }) {
  const text =
    cell.sample === "ok"
      ? "Sample meets minimum"
      : cell.sample === "insufficient_sample"
        ? "Insufficient sample"
        : "No outcomes yet";
  return (
    <span className="inline-flex items-center gap-2">
      <span className="rounded-sm border px-2 py-0.5 font-mono text-xs">{text}</span>
      {cell.incomplete && (
        <span className="rounded-sm border border-risk-mid px-2 py-0.5 font-mono text-xs">
          Incomplete: over 5% unresolvable
        </span>
      )}
    </span>
  );
}

function HeadSection({ head }: { head: TrackRecordHead }) {
  const c = head.pooled;
  const m = c.metrics;
  const id = `head-${head.h}`;
  return (
    <section aria-labelledby={id} className="mt-12">
      <h2 id={id} className="text-lg font-extrabold tracking-tight">
        P({head.label})
      </h2>
      {head.caveat && <p className="mt-1 text-sm text-risk-mid">{head.caveat}</p>}

      <div className="mt-4 rounded-lg border-2 bg-surface p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-base font-extrabold tracking-tight">All model hashes, pooled</h3>
          <SampleBadge cell={c} />
        </div>

        {m ? (
          <div className="mt-4 grid gap-6 lg:grid-cols-[1fr_420px]">
            <div>
              <p className="text-sm">
                Across {fmtInt(m.n)} resolved forecasts from {fmtInt(m.pools)} pools, the committed probabilities had a
                Brier score of {fmtScore(m.brier.value)}; predicted and observed death rates differed by{" "}
                {fmtScore(m.ece)} on average (ECE). {fmtInt(m.unresolvable)} unresolvable rows are excluded from these
                metrics and bounded below.
              </p>
              <dl className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Metric
                  label="Brier score (lower is better)"
                  value={fmtEstimate(m.brier)}
                  note={m.brier_day_ci ? `UTC-day bootstrap: ${fmtInterval(m.brier_day_ci)}` : undefined}
                />
                <Metric
                  label="ECE, 10 equal-mass bins"
                  value={fmtScore(m.ece)}
                  note="Binned ECE is bootstrap-biased; interval not shown."
                />
                <Metric label="ROC-AUC" value={fmtEstimate(m.auc)} />
                <Metric label="Log loss" value={fmtEstimate(m.log_loss)} />
                <Metric
                  label="Brier if unresolvable rows died / survived"
                  value={`${fmtScore(m.brier_bounds.unresolvable_dead)} / ${fmtScore(m.brier_bounds.unresolvable_alive)} (${fmtInt(m.unresolvable)} unresolvable)`}
                />
                <Metric
                  label="Brier with delisted counted as alive"
                  value={m.brier_delisted_as_alive === null ? "—" : fmtScore(m.brier_delisted_as_alive)}
                />
                <Metric
                  label="Baseline A (committed p_a), paired rows of non-baseline models"
                  value={
                    m.baseline_a
                      ? `Brier ${fmtScore(m.baseline_a.brier)}; difference ${fmtDeltaEstimate(m.baseline_a.delta_brier)}`
                      : "Not published: no rows from a non-baseline model, or paired rows below the minimum sample"
                  }
                  note={
                    m.baseline_a
                      ? `${fmtInt(m.baseline_a.n)} rows from ${m.baseline_a.hashes.map(shortHash).join(", ")}${
                          m.baseline_a.delta_brier_day_ci
                            ? `; UTC-day bootstrap ${fmtInterval(m.baseline_a.delta_brier_day_ci)}`
                            : ""
                        }`
                      : undefined
                  }
                />
                <Metric
                  label="Baseline B (committed p_b), same rows"
                  value={
                    m.baseline_b
                      ? `Brier ${fmtScore(m.baseline_b.brier)}; difference ${fmtDeltaEstimate(m.baseline_b.delta_brier)}`
                      : "Not published: no p_b committed, or paired rows below the minimum sample"
                  }
                  note={
                    m.baseline_b?.delta_brier_day_ci
                      ? `UTC-day bootstrap ${fmtInterval(m.baseline_b.delta_brier_day_ci)}`
                      : undefined
                  }
                />
                <Metric label="Baseline C" value="Not computed" />
              </dl>
              <p className="mt-3 text-xs text-muted">
                Rug Actuary estimates, descriptive only. 95% intervals: percentile bootstrap over pools; the UTC-day
                bootstrap is a sensitivity check. A difference below zero favours the model.
              </p>
            </div>
            <div>
              <p className="text-sm">{reliabilityTakeaway(m.reliability, m.ece)}</p>
              {distinctStated(m.reliability) >= MIN_DISTINCT_FOR_DIAGRAM ? (
                <p className="mt-1 text-xs text-muted">
                  Points on the dashed diagonal mean the stated probability matched how often pools were {head.label}.
                </p>
              ) : null}
              <Reliability
                bins={m.reliability}
                caption={`Reliability diagram, P(${head.label}), pooled over model hashes, ${m.n} resolved forecasts`}
              />
            </div>
          </div>
        ) : (
          <p className="mt-3 text-sm text-muted">
            {c.sample === "no_data"
              ? "No forecast for this head has resolved yet. Outcomes are committed when each window closes."
              : `${sampleCopy(c)}. Metrics are published once a cell has at least ${MIN_SAMPLE.rows} resolved rows from ${MIN_SAMPLE.pools} pools with ${MIN_SAMPLE.deaths} deaths and ${MIN_SAMPLE.survivals} survivals (protocol P1 §7).`}
          </p>
        )}
      </div>

      {head.by_model.length > 0 && <ModelTable head={head} />}
    </section>
  );
}

function Metric({ label, value, note }: { label: string; value: string; note?: string | undefined }) {
  return (
    <div className="rounded-md bg-surface-2 p-3">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="mt-1 font-mono text-sm">{value}</dd>
      {note && <dd className="mt-1 text-xs text-muted">{note}</dd>}
    </div>
  );
}

/** A horizontally scrollable table region: focusable for keyboard scrolling, with a hint on small screens. */
function ScrollTable({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <p className="mt-4 text-xs text-muted md:hidden" aria-hidden>
        Scroll sideways to see every column →
      </p>
      <section
        aria-label={label}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard-focusable (WCAG 2.1.1).
        tabIndex={0}
        className="relative mt-2 overflow-x-auto rounded-lg border md:mt-4 focus-visible:outline-3 focus-visible:outline-offset-2"
      >
        {children}
      </section>
    </>
  );
}

function ModelTable({ head }: { head: TrackRecordHead }) {
  return (
    <>
      <ScrollTable label={`P(${head.label}) by model hash, scrollable`}>
        <table className="w-full min-w-[1000px] text-left text-sm">
          <caption className="sr-only">P({head.label}) by model hash</caption>
          <thead className="bg-surface-2 text-xs text-muted">
            <tr>
              <th scope="col" className="px-3 py-2 font-normal">
                Model hash
              </th>
              <th scope="col" className="px-3 py-2 font-normal">
                Commits (first to last, UTC)
              </th>
              <th scope="col" className="px-3 py-2 text-right font-normal">
                Due
              </th>
              <th scope="col" className="px-3 py-2 text-right font-normal">
                Committed
              </th>
              <th scope="col" className="px-3 py-2 font-normal">
                Skipped
              </th>
              <th scope="col" className="px-3 py-2 text-right font-normal">
                Overdue
              </th>
              <th scope="col" className="px-3 py-2 text-right font-normal">
                Invalid
              </th>
              <th scope="col" className="px-3 py-2 text-right font-normal">
                Resolved
              </th>
              <th scope="col" className="px-3 py-2 text-right font-normal">
                Unresolvable
              </th>
              <th scope="col" className="px-3 py-2 text-right font-normal">
                Delisted
              </th>
              <th scope="col" className="px-3 py-2 font-normal">
                Brier, Rug Actuary estimate
              </th>
              <th scope="col" className="px-3 py-2 font-normal">
                Sample
              </th>
            </tr>
          </thead>
          <tbody className="font-mono text-xs">
            {head.by_model.map((c) => (
              <tr key={c.model_hash} className="border-t">
                <td className="px-3 py-2">
                  <a
                    href={`/api/models/${c.model_hash}`}
                    title={c.model_hash ?? undefined}
                    className="text-link underline underline-offset-2"
                  >
                    {shortHash(c.model_hash)}
                  </a>
                </td>
                <td className="px-3 py-2 whitespace-nowrap">
                  {fmtUtc(c.first_commit_at)}
                  <br />
                  {fmtUtc(c.last_commit_at)}
                </td>
                <td className="px-3 py-2 text-right">{fmtInt(c.counts.due)}</td>
                <td className="px-3 py-2 text-right">{fmtInt(c.counts.committed)}</td>
                <td className="px-3 py-2">
                  {c.counts.skipped.length
                    ? c.counts.skipped.map((s, i) => (
                        <span key={s.reason} title={s.reason}>
                          {i > 0 ? ", " : ""}
                          {skipShortLabel(s.reason)} {s.n}
                        </span>
                      ))
                    : "0"}
                </td>
                <td className="px-3 py-2 text-right">{c.counts.overdue === null ? "—" : fmtInt(c.counts.overdue)}</td>
                <td className="px-3 py-2 text-right">{c.counts.invalid === null ? "—" : fmtInt(c.counts.invalid)}</td>
                <td className="px-3 py-2 text-right">
                  {fmtInt(c.counts.resolved)}
                  <span className="text-muted"> ({fmtInt(c.counts.dead)} dead)</span>
                </td>
                <td className="px-3 py-2 text-right">{fmtInt(c.counts.unresolvable)}</td>
                <td className="px-3 py-2 text-right">{fmtInt(c.counts.delisted)}</td>
                <td className="px-3 py-2">
                  {c.metrics
                    ? `${fmtScore(c.metrics.brier.value)} (bounds ${fmtScore(c.metrics.brier_bounds.unresolvable_alive)}–${fmtScore(c.metrics.brier_bounds.unresolvable_dead)})`
                    : "—"}
                </td>
                <td className="px-3 py-2 font-sans">
                  {c.sample === "ok"
                    ? "Meets minimum"
                    : c.sample === "insufficient_sample"
                      ? "Insufficient sample"
                      : "No outcomes yet"}
                  {c.incomplete && <span className="block text-risk-mid">Incomplete</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollTable>
      <p className="mt-2 text-xs text-muted">
        Overdue: committed records still without an outcome 27 h after their window closed. Invalid: records the
        resolver could not score (permanent failure, logged). Neither is dropped from the record (protocol P1 §2).
      </p>
    </>
  );
}

const HEAD_NAME: Record<number, string> = { 24: "24 h", 72: "72 h", 168: "7 days" };

const VALIDATION_STATUS: Record<ValidationEntry["status"], string> = {
  reported: "Scored",
  insufficient_sample: "Insufficient sample",
  not_yet_evaluable: "Not yet evaluable",
  not_scored: "Not scored yet",
  not_applicable: "No validation fold (baseline A model)",
};

const VALIDATION_FLAG: Record<ValidationEntry["flags"][number], string> = {
  scored_not_committed: "Scored, not committed: no forecast was committed under this hash.",
  scored_before_commit: "Scored before the memo committing this hash confirmed on-chain.",
};

function ValidationSection({ entries }: { entries: ValidationEntry[] }) {
  return (
    <section aria-labelledby="validation-title" className="mt-12">
      <h2 id="validation-title" className="text-lg font-extrabold tracking-tight">
        Out-of-sample validation
      </h2>
      <p className="mt-1 text-sm text-muted">
        Per head and model hash, scored once on the validation fold and reported separately from the committed track
        record, never pooled with it (protocol P1 §6, §8). Descriptive.
      </p>
      {entries.length === 0 ? (
        <p className="mt-4 text-sm text-muted">No model hash has been committed yet.</p>
      ) : (
        <ul className="mt-4 grid gap-3 md:grid-cols-3">
          {entries.map((v) => (
            <li key={`${v.h}-${v.model_hash}`} className="rounded-lg border-2 bg-surface p-4">
              <p className="text-sm font-medium">
                {HEAD_NAME[v.h]} head · <span className="font-mono text-xs">{shortHash(v.model_hash)}</span>
              </p>
              <p className="mt-1 text-sm">{VALIDATION_STATUS[v.status]}</p>
              {v.flags.map((f) => (
                <p key={f} className="mt-1 text-xs font-medium text-risk-mid">
                  {VALIDATION_FLAG[f]}
                </p>
              ))}
              {v.status === "reported" && (
                <p className="mt-1 font-mono text-sm">
                  Brier {fmtEstimate(v.brier)}
                  {v.delta_brier_a && <> · vs baseline A {fmtDeltaEstimate(v.delta_brier_a)}</>}
                </p>
              )}
              {v.n !== null && (
                <p className="mt-1 text-xs text-muted">
                  {fmtInt(v.n)} rows{v.pools !== null ? `, ${fmtInt(v.pools)} pools` : ""}
                  {v.deaths !== null ? `, ${fmtInt(v.deaths)} deaths` : ""}
                </p>
              )}
              {v.note && <p className="mt-1 text-xs text-muted">{v.note}</p>}
              {v.report_url && (
                <a href={v.report_url} className="mt-1 inline-block text-xs text-link underline underline-offset-2">
                  Report
                  <span className="sr-only">
                    {" "}
                    for model {v.model_hash}, {HEAD_NAME[v.h]} head
                  </span>
                </a>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function ConfirmatorySection({ data }: { data: TrackRecord }) {
  const r = data.confirmatory.result;
  const s = data.snapshots;
  return (
    <section
      aria-labelledby="confirmatory-title"
      className="rounded-lg border-2 border-border bg-surface p-5 shadow-sticker-ink"
    >
      <h2 id="confirmatory-title" className="text-base font-extrabold tracking-tight">
        Pre-registered confirmatory test (protocol P1 §7)
      </h2>
      <p className="mt-2 text-sm">{data.confirmatory.verdict}</p>
      {r && (
        <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-muted">Head</dt>
          <dd className="font-mono text-xs">
            {confirmatoryHeadLabel(r)}
            {r.primary_sample &&
              ` (72 h rows: ${fmtInt(r.primary_sample.n)} rows, ${fmtInt(r.primary_sample.pools)} pools, ${fmtInt(r.primary_sample.deaths)} deaths: below the minimum sample)`}
          </dd>
          {r.unverified_hashes.length > 0 && (
            <>
              <dt className="text-muted">Unverified models</dt>
              <dd className="font-mono text-xs">{r.unverified_hashes.map(shortHash).join(", ")}</dd>
            </>
          )}
          {r.order_violations.length > 0 && (
            <>
              <dt className="text-muted">Protocol breaches</dt>
              <dd className="font-mono text-xs">
                {r.order_violations
                  .map((v) => `${shortHash(v.model_hash)} ${v.rule.replaceAll("_", " ")}${v.h ? ` (${v.h} h)` : ""}`)
                  .join("; ")}
              </dd>
            </>
          )}
          <dt className="text-muted">Rows, pools</dt>
          <dd className="font-mono text-xs">
            {fmtInt(r.n)} rows, {fmtInt(r.pools)} pools, {fmtInt(r.deaths)} deaths (window end by{" "}
            {fmtUtc(r.window_end_cutoff)})
          </dd>
          <dt className="text-muted">Left out</dt>
          <dd className="font-mono text-xs">
            {fmtInt(r.unresolved)} without an on-chain outcome, {fmtInt(r.unresolvable)} unresolvable,{" "}
            {fmtInt(r.dropped_no_pa)} without a committed p_a
            {r.rates_hashes.length ? `; baseline A models ${r.rates_hashes.map(shortHash).join(", ")}` : ""}
            {r.baseline_a_head_hashes.length
              ? `; ${r.head} h head is baseline A in ${r.baseline_a_head_hashes.map(shortHash).join(", ")}`
              : ""}
          </dd>
          <dt className="text-muted">ΔBrier vs baseline A</dt>
          <dd className="font-mono text-xs">{fmtDelta(r.delta_brier)}</dd>
          <dt className="text-muted">95% CI, pools</dt>
          <dd className="font-mono text-xs">{r.ci_pool ? fmtInterval(r.ci_pool) : "—"}</dd>
          <dt className="text-muted">95% CI, UTC days</dt>
          <dd className="font-mono text-xs">{r.ci_day ? fmtInterval(r.ci_day) : "—"}</dd>
          <dt className="text-muted">Model hashes</dt>
          <dd className="font-mono text-xs">{r.hashes.length ? r.hashes.map(shortHash).join(", ") : "—"}</dd>
          <dt className="text-muted">Resolve batches</dt>
          <dd className="font-mono text-xs break-all">
            {r.resolve_batches.length} (confirmed by {fmtUtc(r.analysis_at)})
          </dd>
          <dt className="text-muted">Rows sha256</dt>
          <dd className="font-mono text-xs break-all">{r.rows_sha256}</dd>
          <dt className="text-muted">Computed</dt>
          <dd className="font-mono text-xs">{fmtUtc(r.computed_at)}</dd>
        </dl>
      )}
      <p className="mt-3 text-xs text-muted">
        Every other number on this page is a descriptive Rug Actuary estimate and supports no claim.{" "}
        {s.metrics_from === "nightly" &&
          `Estimates and intervals: nightly run of ${fmtUtc(s.nightly_at)}. Counts: ${fmtUtc(s.hourly_at ?? s.nightly_at)} and live.`}
        {s.metrics_from === "hourly" &&
          `Estimates: hourly run of ${fmtUtc(s.hourly_at)}, without intervals until the first nightly run.`}
      </p>
    </section>
  );
}

function SkipsSection({ data }: { data: TrackRecord }) {
  const perModel = !data.empty;
  return (
    <section aria-labelledby="skips-title" className="mt-12">
      <h2 id="skips-title" className="text-lg font-extrabold tracking-tight">
        Decision points without a committed forecast
      </h2>
      <p className="mt-1 text-sm text-muted">
        Every skipped point is counted. Points skipped because no model was committed yet came before the track record
        started (protocol P1 §2) and are shown for completeness.
        {perModel
          ? " In-scope skips (for example a commit that could not confirm within an hour of t0) are listed per model above."
          : ""}
      </p>
      <div className="mt-4 grid gap-4 md:grid-cols-2">
        <ReasonList
          title="Scope unknown (skipped before the scope check)"
          rows={data.scope_unknown}
          label={skipShortLabel}
          empty="None recorded."
        />
        <ReasonList title="Out of scope" rows={data.out_of_scope} label={skipShortLabel} empty="None recorded." />
      </div>
    </section>
  );
}

function ReasonList({
  title,
  rows,
  label,
  empty,
}: {
  title: string;
  rows: { reason: string; n: number }[];
  label: (reason: string) => string;
  empty: string;
}) {
  return (
    <div className="rounded-lg border-2 bg-surface p-4">
      <h3 className="text-sm font-medium">{title}</h3>
      {rows.length === 0 ? (
        <p className="mt-2 text-sm text-muted">{empty}</p>
      ) : (
        <dl className="mt-2 grid grid-cols-[1fr_auto] gap-x-4 gap-y-2 text-sm">
          {rows.map((r) => (
            <div key={r.reason} className="contents">
              <dt>
                {label(r.reason)}
                {label(r.reason).toLowerCase() === r.reason.toLowerCase() ? null : (
                  <span className="ml-1 font-mono text-xs text-muted">({r.reason})</span>
                )}
              </dt>
              <dd className="text-right font-mono">{fmtInt(r.n)}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

const KIND_LABEL: Record<BatchSummary["kind"], string> = {
  protocol: "Protocol",
  commit: "Commit",
  resolve: "Resolve",
  model: "Model",
  confirmatory: "Confirmatory test",
};

function BatchesSection() {
  const q = useInfiniteQuery(batchesQuery);
  const batches = q.data?.pages.flatMap((p) => p.batches) ?? [];
  return (
    <section aria-labelledby="batches-title" className="mt-12">
      <h2 id="batches-title" className="text-lg font-extrabold tracking-tight">
        On-chain batches
      </h2>
      <p className="mt-1 text-sm text-muted">
        Commit batches hold forecasts; resolve batches hold outcomes of one head and the batch Brier score in their
        Memo.
      </p>
      {q.isError && (
        <p role="alert" className="mt-4 text-sm">
          Could not load batches: {q.error.message}.{" "}
          <Button variant="link" className="h-auto p-0" onClick={() => void q.refetch()}>
            Retry
          </Button>
        </p>
      )}
      {q.isPending && <div className="mt-4 h-64 animate-pulse rounded-lg border-2 bg-surface" aria-hidden />}
      {batches.length > 0 && (
        <ScrollTable label="On-chain batches, scrollable">
          <table className="w-full min-w-[760px] text-left text-sm">
            <caption className="sr-only">On-chain batches, newest first</caption>
            <thead className="bg-surface-2 text-xs text-muted">
              <tr>
                <th scope="col" className="px-3 py-2 font-normal">
                  Batch
                </th>
                <th scope="col" className="px-3 py-2 font-normal">
                  Kind
                </th>
                <th scope="col" className="px-3 py-2 font-normal">
                  Confirmed (UTC)
                </th>
                <th scope="col" className="px-3 py-2 text-right font-normal">
                  Records
                </th>
                <th scope="col" className="px-3 py-2 font-normal">
                  Batch Brier
                </th>
                <th scope="col" className="px-3 py-2 font-normal">
                  Merkle root
                </th>
                <th scope="col" className="px-3 py-2 font-normal">
                  Links
                </th>
              </tr>
            </thead>
            <tbody className="font-mono text-xs">
              {batches.map((b) => (
                <tr key={b.batch_id} className="border-t">
                  <td className="px-3 py-2 whitespace-nowrap">{b.batch_id}</td>
                  <td className="px-3 py-2 font-sans">{KIND_LABEL[b.kind]}</td>
                  <td className="px-3 py-2 whitespace-nowrap">{fmtUtc(b.block_time)}</td>
                  <td className="px-3 py-2 text-right">{b.n > 0 ? fmtInt(b.n) : "—"}</td>
                  <td className="px-3 py-2">{b.kind === "resolve" ? fmtScore(b.brier) : "—"}</td>
                  <td className="px-3 py-2" title={b.merkle_root ?? undefined}>
                    {shortHash(b.merkle_root)}
                  </td>
                  <td className="px-3 py-2 font-sans">
                    <span className="flex gap-3">
                      <TxLink batch={b} />
                      {b.public_url && (
                        <a href={b.public_url} className="text-link underline underline-offset-2">
                          JSONL<span className="sr-only"> file of batch {b.batch_id}</span>
                        </a>
                      )}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollTable>
      )}
      {q.data && batches.length === 0 && <p className="mt-4 text-sm text-muted">No confirmed batches yet.</p>}
      {q.hasNextPage && (
        <Button
          className="mt-4"
          variant="outline"
          onClick={() => void q.fetchNextPage()}
          disabled={q.isFetchingNextPage}
        >
          {q.isFetchingNextPage ? "Loading…" : "Load older batches"}
        </Button>
      )}
    </section>
  );
}
