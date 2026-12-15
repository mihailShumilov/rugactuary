import { ESTIMATE_LABEL, formatPDeath, type MarketQuestion, shortAddress } from "@rug-actuary/core";
import { useInfiniteQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import { CopyCommand } from "@/components/copy-command";
import { Card, CardTitle, EstimateTag, ModeBanner, Sticker, Takeaway } from "@/components/token/ui";
import { Button } from "@/components/ui/button";
import { fmtUtcShort } from "@/lib/format";
import { type MarketHead, type MarketMinOffset, type MarketState, marketsQuery } from "@/lib/markets-api";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/builders")({
  loader: ({ context }) => {
    void context.queryClient.prefetchInfiniteQuery(marketsQuery("open", null, null));
  },
  component: BuildersPage,
});

const HEADS: { value: MarketHead; label: string }[] = [
  { value: null, label: "all" },
  { value: 24, label: "24 h" },
  { value: 72, label: "72 h" },
  { value: 168, label: "7 d" },
];
const AGES: { value: MarketMinOffset; label: string }[] = [
  { value: null, label: "all" },
  { value: 6, label: "≥ 6 h" },
  { value: 24, label: "≥ 24 h" },
];
const SETTLE_EXAMPLE = "https://github.com/mihailShumilov/rugactuary/blob/main/examples/settle-market.ts";
const SETTLE_CMD = "pnpm exec tsx examples/settle-market.ts --limit 5";
const HEAD_LABEL: Record<number, string> = { 24: "24 h", 72: "72 h", 168: "7 d" };
const VERIFY_CMD = "pnpm verify outcomes <resolve_batch_id>";
const LINK = "inline-flex min-h-11 items-center text-link underline underline-offset-2";

const pct = formatPDeath;
const utc = (t: number) => `${fmtUtcShort(t)} UTC`;
const iso = (t: number) => new Date(t * 1000).toISOString();

/** Demo data has no real transactions: no explorer links there (same rule as the receipts card). */
function txHref(mode: string, sig: string | null): string | null {
  if (mode === "fixtures" || !sig || sig.startsWith("FixtureSynthetic")) return null;
  return `https://solscan.io/tx/${sig}`;
}

function outcomeWord(o: NonNullable<MarketQuestion["outcome"]>): string {
  return o.status === "unresolvable" ? "void" : o.status;
}

function BuildersPage() {
  const [state, setState] = useState<MarketState>("open");
  const [head, setHead] = useState<MarketHead>(null);
  const [minAge, setMinAge] = useState<MarketMinOffset>(null);
  const q = useInfiniteQuery(marketsQuery(state, head, minAge));
  const first = q.data?.pages[0];
  const questions = q.data?.pages.flatMap((p) => p.questions) ?? [];
  const mode = first?.mode ?? "live";

  return (
    <>
      <ModeBanner />
      <div className="mx-auto max-w-content px-4 py-10 md:px-6 md:py-14">
        <Sticker>for builders</Sticker>
        <h1 className="mt-3 text-2xl font-extrabold tracking-tight">builders</h1>
        <p className="mt-3 max-w-3xl text-base text-muted">
          Every forecast is a yes/no question: is this token dead at hour 24, 72 or day 7? Each has a committed
          probability, and each outcome is committed on Solana in a Merkle batch before anyone can edit it, so a market
          can settle against it and anyone can check the record. That is verifiable, not trustless: the outcome is our
          label L1 applied to CoinGecko data, not an on-chain fact about the token.
        </p>

        <Card className="mt-8" aria-labelledby="settle-title">
          <CardTitle id="settle-title">settle a market</CardTitle>
          {first ? (
            <p className="mt-3 max-w-3xl text-sm">{first.settlement}</p>
          ) : (
            <div
              className="mt-3 h-20 max-w-3xl animate-pulse rounded-md bg-surface-2"
              aria-hidden={q.isPending || undefined}
            >
              {q.isError ? <span className="sr-only">Settlement text unavailable until the feed loads.</span> : null}
            </div>
          )}
          <ul className="mt-3 max-w-3xl list-disc space-y-1 pl-5 text-sm">
            <li>
              <strong>YES</strong>: the outcome says dead. <strong>NO</strong>: it says alive. <strong>void</strong>:
              status unresolvable, return stakes.
            </li>
            <li>
              The label is defined in{" "}
              <Link to="/method" hash="predicted" className="text-link underline underline-offset-2">
                method: what counts as dead (label L1)
              </Link>
              . Dead includes going quiet, so an inactive pool can resolve YES.
            </li>
          </ul>
          <h3 className="mt-4 text-sm font-bold">verify an outcome yourself</h3>
          <ol className="mt-1 max-w-3xl list-decimal space-y-1 pl-5 text-sm">
            <li>Fetch the resolve batch JSONL (the outcome&apos;s records link).</li>
            <li>Rebuild its Merkle root from the records.</li>
            <li>Compare it with the RA1|resolve memo on Solana. One command does all three:</li>
          </ol>
          <div className="mt-3 max-w-3xl">
            <CopyCommand command={VERIFY_CMD} label="verify command" />
          </div>
          <h3 className="mt-4 text-sm font-bold">or run a settlement consumer</h3>
          <p className="mt-1 max-w-3xl text-sm">
            <a className={LINK} href={SETTLE_EXAMPLE} target="_blank" rel="noreferrer">
              settle-market.ts<span className="sr-only"> on GitHub, opens in a new tab</span>
            </a>
            : a 100-line settlement script that verifies every outcome on-chain.
          </p>
          <div className="mt-2 max-w-3xl">
            <CopyCommand command={SETTLE_CMD} label="settlement script command" />
          </div>
        </Card>

        <section aria-labelledby="feed-title" className="mt-8">
          <h2 id="feed-title" className="text-lg font-extrabold tracking-tight">
            live questions
          </h2>
          <Takeaway>
            Newest first,{" "}
            {state === "open" ? "waiting for their window to end" : "settled in a confirmed resolve batch"}. p(dead) is
            a <EstimateTag />, not a quote.
          </Takeaway>
          <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-2">
            <Toggle
              label="Question state"
              value={state}
              onChange={setState}
              options={[
                { value: "open", label: "open" },
                { value: "resolved", label: "resolved" },
              ]}
            />
            <Toggle
              label="Horizon"
              value={head}
              onChange={setHead}
              options={HEADS.map((h) => ({ value: h.value, label: h.label }))}
            />
            <Toggle label="Pool age at forecast" value={minAge} onChange={setMinAge} options={AGES} />
          </div>
          <p className="mt-2 max-w-3xl text-xs text-muted">
            Questions asked when the pool was 24 h old or more are far less one-sided than the ones asked in its first
            hours, which is where most p ≥ 0.98 forecasts come from.
          </p>
          <ReadingNote questions={questions} state={state} />

          <div className="mt-4" aria-live="polite" aria-busy={q.isPending}>
            {q.isPending && <FeedSkeleton />}
            {q.isError && (
              <div role="alert" className="rounded-lg border-2 bg-surface p-6">
                <p className="font-medium">Could not load the questions.</p>
                <p className="mt-1 text-sm text-muted">{q.error.message}. Check your connection and try again.</p>
                <Button className="mt-4" variant="outline" onClick={() => void q.refetch()}>
                  Retry
                </Button>
              </div>
            )}
            {q.data && questions.length === 0 && (
              <p className="rounded-md border-2 border-dashed border-border p-4 text-sm">
                {state === "resolved"
                  ? `No ${head === null ? "" : `${HEAD_LABEL[head]} `}question has resolved yet. Outcomes appear after a window ends and its resolve batch is confirmed on Solana.`
                  : `No ${head === null ? "" : `${HEAD_LABEL[head]} `}question is open right now. New ones land with each committed forecast batch.`}
              </p>
            )}
            {q.data && questions.length > 0 && <Feed questions={questions} mode={mode} state={state} />}
            {q.hasNextPage && (
              <Button
                className="mt-4 min-h-11"
                variant="outline"
                disabled={q.isFetchingNextPage}
                onClick={() => void q.fetchNextPage()}
              >
                {q.isFetchingNextPage ? "loading…" : "load more"}
              </Button>
            )}
          </div>
        </section>

        <ApiSection sample={questions[0] ?? null} />

        <Card className="mt-8" aria-labelledby="caveats-title">
          <CardTitle id="caveats-title">honest caveats</CardTitle>
          <ul className="mt-3 max-w-3xl list-disc space-y-2 pl-5 text-sm">
            <li>
              Since 7 Dec the live model is M1, a first trained model (gradient-boosted trees) for the 24 h question,
              calibrated on only 5 surviving pools, so most pools get p ≥ 0.98. Its 72 h and 7-day answers are still
              base-rate placeholders. Before it, base-rate tables (M0, M0.1) scored about as well as the best constant
              guess. On the pre-registered 15 Dec test M1 beat the base rate on the 24 h head (ΔBrier &minus;0.022, 95%
              interval &minus;0.028 to &minus;0.015); it is not shown to beat a simple logistic baseline. Details are on
              the{" "}
              <Link to="/track-record" className="text-link underline underline-offset-2">
                track record
              </Link>
              .
            </li>
            <li>
              &ldquo;Dead&rdquo; includes going quiet: a pool with almost no volume at the window end counts as dead
              even if the token still trades elsewhere.
            </li>
            <li>
              Outcomes are labels by our protocol, applied to CoinGecko data. They are not on-chain facts about the
              token, and not a claim about intent, fraud or scams.
            </li>
          </ul>
        </Card>
        <p className="mt-6 text-xs text-muted">
          {first ? `${first.attribution} ` : "Data provided by CoinGecko. On-chain data provided by GeckoTerminal. "}
          Probabilities are {ESTIMATE_LABEL}s.
        </p>
      </div>
    </>
  );
}

/** How to read the feed, plus the share of resolved YES outcomes on this page that are "went quiet" (computed here). */
function ReadingNote({ questions, state }: { questions: MarketQuestion[]; state: MarketState }) {
  const yes = questions.filter((m) => m.outcome?.status === "dead");
  const quiet = yes.filter((m) => m.outcome?.death_reason === "inactive").length;
  return (
    <aside
      aria-label="How to read these"
      className="mt-3 max-w-3xl rounded-md border-2 border-dashed border-border p-3"
    >
      <h3 className="text-sm font-bold">how to read these</h3>
      <ul className="mt-1 list-disc space-y-1 pl-5 text-sm">
        <li>
          &ldquo;Dead at hour H&rdquo; is the token&apos;s state at hour H under label L1, not a cumulative &ldquo;died
          by H&rdquo;. A pool can look dead at one hour and alive at the next.
        </li>
        <li>The inactivity window differs by horizon, so p(24 h) can be above p(72 h) for the same token.</li>
        {state === "resolved" ? (
          <li data-testid="inactive-share">
            {yes.length === 0
              ? "No resolved YES outcome on this page yet, so no inactivity share."
              : `Of ${yes.length} resolved YES outcome${yes.length === 1 ? "" : "s"} on this page, ${quiet} (${Math.round((quiet / yes.length) * 100)}%) died by inactivity (went quiet), n = ${yes.length}.`}
          </li>
        ) : null}
      </ul>
    </aside>
  );
}

function Toggle<T extends string | number | null>({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: string }[];
}) {
  return (
    <fieldset className="m-0 flex min-w-0 items-center gap-2 border-0 p-0">
      <legend className="sr-only">{label}</legend>
      <span aria-hidden className="text-sm text-muted">
        {label === "Horizon" ? "horizon" : label === "Pool age at forecast" ? "pool age" : "state"}
      </span>
      <div className="flex gap-2">
        {options.map((o) => (
          <button
            key={String(o.value)}
            type="button"
            aria-pressed={o.value === value}
            onClick={() => onChange(o.value)}
            className={cn(
              "min-h-11 min-w-11 rounded-full border-2 border-border px-3 text-sm font-bold",
              o.value === value ? "bg-accent text-accent-contrast shadow-sticker-ink" : "bg-surface hover:bg-surface-2",
            )}
          >
            {o.label}
          </button>
        ))}
      </div>
    </fieldset>
  );
}

function FeedSkeleton() {
  return (
    <div role="status" aria-label="Loading questions" className="space-y-3">
      {Array.from({ length: 4 }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder rows
        <div key={i} className="h-36 animate-pulse rounded-md border-2 border-border bg-surface-2 md:h-14" />
      ))}
    </div>
  );
}

function Feed({ questions, mode, state }: { questions: MarketQuestion[]; mode: string; state: MarketState }) {
  const resolved = state === "resolved";
  return (
    <>
      <ul className="space-y-3 md:hidden">
        {questions.map((m) => (
          <li key={m.id} data-question className="rounded-md border-2 border-border bg-surface p-3">
            <div className="flex items-center justify-between gap-2">
              <TokenLink m={m} />
              <span className="shrink-0 whitespace-nowrap font-mono text-xs text-muted">
                dead by {HEAD_LABEL[m.h]}?
              </span>
            </div>
            <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
              <dt className="text-muted">asked</dt>
              <dd>at hour {m.offset_h}</dd>
              <dt className="text-muted">resolves</dt>
              <dd>
                <time dateTime={iso(m.resolves_at)}>{utc(m.resolves_at)}</time>
              </dd>
              <dt className="text-muted">p(dead)</dt>
              <dd className="font-mono">
                {pct(m.p_death)} <span className="text-xs text-muted">{ESTIMATE_LABEL}</span>
              </dd>
              {resolved && m.outcome ? (
                <>
                  <dt className="text-muted">outcome</dt>
                  <dd>
                    <OutcomeText o={m.outcome} />
                  </dd>
                </>
              ) : null}
            </dl>
            <Links m={m} mode={mode} />
          </li>
        ))}
      </ul>
      <section
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard-focusable (WCAG 2.1.1).
        tabIndex={0}
        aria-label="Questions, scrollable"
        className="hidden overflow-x-auto rounded-lg border-2 border-border bg-surface focus-visible:outline-3 focus-visible:outline-offset-2 md:block"
      >
        <table className="w-full text-left text-sm">
          <caption className="sr-only">{resolved ? "Resolved" : "Open"} dead-or-alive questions</caption>
          <thead className="bg-surface-2 text-xs text-muted">
            <tr>
              <th scope="col" className="px-3 py-2 font-normal">
                Token
              </th>
              <th scope="col" className="px-3 py-2 font-normal">
                Dead by
              </th>
              <th scope="col" className="px-3 py-2 font-normal">
                Asked at hour
              </th>
              <th scope="col" className="px-3 py-2 font-normal">
                Resolves at (UTC)
              </th>
              <th scope="col" className="px-3 py-2 font-normal">
                p(dead), {ESTIMATE_LABEL}
              </th>
              {resolved ? (
                <th scope="col" className="px-3 py-2 font-normal">
                  Outcome
                </th>
              ) : null}
              <th scope="col" className="px-3 py-2 font-normal">
                Receipts
              </th>
            </tr>
          </thead>
          <tbody>
            {questions.map((m) => (
              <tr key={m.id} data-question className="border-t align-top">
                <th scope="row" className="px-3 py-2 font-normal">
                  <TokenLink m={m} />
                </th>
                <td className="px-3 py-2 font-mono">{HEAD_LABEL[m.h]}</td>
                <td className="px-3 py-2 font-mono">{m.offset_h}</td>
                <td className="px-3 py-2 font-mono">
                  <time dateTime={iso(m.resolves_at)}>{fmtUtcShort(m.resolves_at)}</time>
                </td>
                <td className="px-3 py-2 font-mono">{pct(m.p_death)}</td>
                {resolved ? <td className="px-3 py-2">{m.outcome ? <OutcomeText o={m.outcome} /> : "—"}</td> : null}
                <td className="px-3 py-2">
                  <Links m={m} mode={mode} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </>
  );
}

function TokenLink({ m }: { m: MarketQuestion }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Link
        to="/t/$mint"
        params={{ mint: m.mint }}
        className="inline-flex min-h-11 items-center font-mono font-bold underline underline-offset-2"
        title={m.mint}
      >
        {shortAddress(m.mint)}
        <span className="sr-only"> token page</span>
      </Link>
      <span className="text-xs text-muted">
        {m.dex} · {m.quote}
      </span>
    </span>
  );
}

function OutcomeText({ o }: { o: NonNullable<MarketQuestion["outcome"]> }) {
  const word = outcomeWord(o);
  return (
    <span>
      <strong>{word}</strong>
      {o.death_reason ? <span className="text-muted"> · {o.death_reason}</span> : null}
      {o.death_time ? (
        <span className="block font-mono text-xs text-muted">
          <time dateTime={iso(o.death_time)}>{utc(o.death_time)}</time>
        </span>
      ) : null}
    </span>
  );
}

function Links({ m, mode }: { m: MarketQuestion; mode: string }) {
  const commit = txHref(mode, m.commit.tx_sig);
  const resolve = m.outcome ? txHref(mode, m.outcome.tx_sig) : null;
  return (
    <span className="mt-1 flex flex-wrap gap-x-4 text-sm">
      {commit ? (
        <a className={LINK} href={commit} target="_blank" rel="noreferrer">
          commit tx<span className="sr-only"> on Solscan, opens in a new tab</span>
        </a>
      ) : null}
      {resolve ? (
        <a className={LINK} href={resolve} target="_blank" rel="noreferrer">
          resolve tx<span className="sr-only"> on Solscan, opens in a new tab</span>
        </a>
      ) : null}
      {m.outcome ? (
        <a className={LINK} href={m.outcome.records_url}>
          outcome records<span className="sr-only"> for batch {m.outcome.resolve_batch_id}</span>
        </a>
      ) : null}
      {mode === "fixtures" ? (
        <span className="inline-flex min-h-11 items-center text-xs text-muted">demo data: no on-chain receipts</span>
      ) : (
        <a className={LINK} href={m.commit.proof_url}>
          proof
        </a>
      )}
    </span>
  );
}

function ApiSection({ sample }: { sample: MarketQuestion | null }) {
  const origin = typeof window === "undefined" ? "https://rug-actuary.example" : window.location.origin;
  return (
    <section aria-labelledby="api-title" className="mt-8">
      <h2 id="api-title" className="text-lg font-extrabold tracking-tight">
        api
      </h2>
      <p className="mt-1 max-w-3xl text-sm text-muted">
        No key needed, CORS is open. Page with <code className="font-mono">cursor</code> from{" "}
        <code className="font-mono">next_cursor</code>; <code className="font-mono">h</code> is 24, 72 or 168.
      </p>
      <div className="mt-3 max-w-3xl space-y-3">
        <CopyCommand command={`curl "${origin}/api/markets?state=open&h=72&limit=20"`} label="open feed curl command" />
        <CopyCommand
          command={`curl "${origin}/api/markets?state=resolved&h=24&limit=20"`}
          label="resolved feed curl command"
        />
      </div>
      {sample ? (
        <>
          <h3 className="mt-4 text-sm font-bold">one question</h3>
          <section
            // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard-focusable (WCAG 2.1.1).
            tabIndex={0}
            aria-label="Sample question JSON, scrollable"
            className="mt-2 max-h-96 max-w-3xl overflow-auto rounded-md border-2 border-border bg-surface-2 p-3 focus-visible:outline-3 focus-visible:outline-offset-2"
          >
            <pre className="font-mono text-xs">{JSON.stringify(sample, null, 2)}</pre>
          </section>
        </>
      ) : null}
    </section>
  );
}
