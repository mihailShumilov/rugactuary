import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ExternalLink } from "lucide-react";
import type { ReactNode } from "react";
import { EstimateTag, ModeBanner, Sticker } from "@/components/token/ui";
import { trackRecordQuery } from "@/lib/api";
import { fmtUtc } from "@/lib/format";

export const Route = createFileRoute("/method")({
  loader: ({ context }) => {
    void context.queryClient.prefetchQuery(trackRecordQuery);
  },
  component: MethodPage,
});

/**
 * Protocol P1 commitment as recorded in the repo README (`<!-- PROTOCOL_TX -->` block), used only when
 * /api/track-record has no protocol batch to show. The full protocol hash is the memo value (engine PROTOCOL_HASH).
 */
const PROTOCOL_FALLBACK = {
  tx_sig: "3SQB1FSCw7wwm48GEigbePpMBFt48FNB9dKSpmpjQFBSLNVw2SdQwWMs4rY3MqqCtf16YRseDzvMaQbv89Xy9wR8",
  slot: 477103145,
  block_time: Date.UTC(2026, 11, 3, 20, 21) / 1000,
  protocol_hash: "7b0d0bd93e70b4d0d69853e20f0e8db80283d4eb52df2e9cac1deb2097c9485d",
  model_hash: "8d82a06770da9b090d4d0a5e517c76b94b9c4bd147c47cd16276c7a72091249f",
} as const;

const TOC = [
  ["predicted", "what is predicted"],
  ["scope", "scope"],
  ["no-look-ahead", "no look-ahead"],
  ["models", "models and baselines"],
  ["evaluation", "calibration, metrics and the one test"],
  ["sizing", "from probability to size"],
  ["limits", "known limitations"],
  ["data", "data and attribution"],
  ["receipts", "on-chain receipts"],
] as const;

function MethodPage() {
  return (
    <>
      <ModeBanner />
      <div className="mx-auto max-w-content px-4 py-10 md:px-6 md:py-14">
        <Sticker>how it works</Sticker>
        <h1 className="mt-3 text-2xl font-extrabold tracking-tight">method</h1>
        <p className="mt-3 max-w-3xl text-base text-muted">
          This page summarises protocol P1. If the two ever differ, the protocol wins. Probabilities on this site are{" "}
          <EstimateTag />
          s, not facts, and soft death is not a claim about intent, fraud or scams.
        </p>

        <div className="mt-8 grid gap-8 lg:grid-cols-[14rem_1fr]">
          <nav aria-label="On this page" className="lg:sticky lg:top-4 lg:self-start">
            <h2 className="text-sm font-extrabold tracking-tight">on this page</h2>
            <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm marker:text-muted">
              {TOC.map(([id, label]) => (
                <li key={id}>
                  <a
                    href={`#${id}`}
                    className="inline-flex min-h-8 items-center text-link underline underline-offset-2"
                  >
                    {label}
                  </a>
                </li>
              ))}
            </ol>
          </nav>

          <article className="max-w-3xl space-y-10">
            <Section id="predicted" title="what is predicted">
              <p>
                For a pool in scope, at prediction time t0: the probability that the pool is in a{" "}
                <strong>soft-dead</strong> state at the end of a window of length H, where H is 24 h, 72 h or 7 days.
                Each horizon is its own head, evaluated separately. The window starts at the block time of the Solana
                transaction that commits the forecast.
              </p>
              <p>
                The label is the state at the window end, not &ldquo;ever dead during the window&rdquo;: a pool that
                collapses and then recovers before the end is labelled alive. The 72 h head is the primary evaluation
                head. The 7-day head is the headline number, but it has no out-of-sample validation.
              </p>
              <h3 className="font-bold">what counts as dead (label L1)</h3>
              <p>A pool is dead at the window end if any of these hold:</p>
              <ul className="list-disc space-y-1 pl-5">
                <li>price collapse: end price is at most 10% of the price at t0;</li>
                <li>liquidity collapse: end reserve is at most the larger of $2,000 and 15% of the reserve at t0;</li>
                <li>
                  inactivity: USD volume over the last 12 h (24 h head), 24 h (72 h head) or 48 h (7-day head) before
                  the window end is below $100.
                </li>
              </ul>
              <p>
                A pool that has disappeared from two successful observations (at the window end and 24 h later) counts
                as dead, and a sensitivity analysis that counts it as alive is always shown next to the primary one.
                Rows that cannot be resolved are excluded from point metrics and reported as bounds.
              </p>
            </Section>

            <Section id="scope" title="scope">
              <p>
                A forecast exists only if all of these hold at t0; otherwise the site shows the reason instead of a
                number.
              </p>
              <ol className="list-decimal space-y-1 pl-5">
                <li>Solana, on PumpSwap or Meteora DAMM v2.</li>
                <li>Quote token is wSOL, USDC or a tokenized stock.</li>
                <li>Pool age between 1 h and 7 days.</li>
                <li>At least 20 trades in the 6 h before t0.</li>
                <li>Observed reserve of at least $25,000 at t0 (never reconstructed).</li>
                <li>The base mint is not on the majors denylist.</li>
                <li>A non-anomalous trade price exists at or before t0.</li>
              </ol>
              <p>
                Decision points are at pool creation plus 1, 6, 24 and 72 h. A point more than 30 minutes late is
                skipped, and a forecast that cannot be committed within an hour of t0 is skipped and counted, never
                committed late.
              </p>
              <p>
                The data is built forward: every discovered pool is recorded at creation and its outcome is resolved
                from its own end-of-window state. CoinGecko&rsquo;s pool index keeps almost no drained pools after about
                7 days, so a historical window would only contain survivors. A separate backfill of recent pools is
                descriptive only: it is never a forecast, never committed and never training data.
              </p>
            </Section>

            <Section id="no-look-ahead" title="no look-ahead">
              <p>
                All features are computed in one file from data with a timestamp at or before t0: trades, closed
                candles, creation-time metadata, liquidity events before t0 and decision-point snapshots up to t0.
                Current-state fields such as holder counts and top-10 share never feed a feature. Feature vectors are
                canonicalised, rounded to 6 decimals and hashed, and the hash is committed with each forecast. Features
                are never recomputed for a past t0.
              </p>
              <p>
                Feature groups: context (age, decision point, DEX, quote), liquidity, flow, participants, developer
                behaviour and price path. Missing values stay explicit missing values.
              </p>
            </Section>

            <Section id="models" title="models and baselines">
              <p>
                <strong>The live model is M1 (since 7 Dec):</strong> gradient-boosted trees with isotonic calibration
                for the 24 h head, trained on resolved forward records only. Its calibration fold had just 5 surviving
                pools, so the map has three levels and most pools get p = 0.999, shown as ≥98%. Its 72 h and 7-day heads
                are copies of its 24 h baseline A and are placeholders, not estimates: a trained 72 h head needs more
                days of resolved data than exist before 15 Dec.
              </p>
              <p>
                <strong>Two planned replacements did not ship.</strong> M2 (9 Dec) was not built: its rule for splitting
                the data found no valid split. M3 (12 Dec) was built and failed its release gate, which was fixed before
                the build: it has 4 calibrated levels below 98% and the gate needs 5. So M1 stays live through the 15
                Dec test.
              </p>
              <p>
                Before M1 the live models were base-rate tables: M0 (from 3 Dec) and M0.1 (from 7 Dec morning), the
                observed death rate per head, DEX and decision point. Every model is frozen and hashed, and its
                probability is stored in every committed forecast. Baselines are A (base rate), B (logistic regression)
                and C (the GeckoTerminal GT Score mapped to a probability). A model is only worth shipping if it beats
                baseline A, and <strong>if it does not beat baseline A we say so</strong>, with the interval and sample
                size, and ship the best-calibrated model, which may be baseline A itself.
              </p>
              <p>
                No reverting: before the analysis time, a base-rate hash cannot be committed after a trained one. Every
                model hash ever committed is listed on the{" "}
                <Link to="/track-record" className="text-link underline underline-offset-2">
                  track record
                </Link>
                , including replaced ones. Any change to scope, label, features or protocol is a new version with a new
                on-chain commit; earlier forecasts stay attributed to their version.
              </p>
            </Section>

            <Section id="evaluation" title="calibration, metrics and the one test">
              <p>
                Splits are by pool and by creation time: train, calibration and validation folds, with the cut times
                written into the model file (so covered by its hash) before any validation row is scored. The model hash
                is committed on-chain before its validation fold is scored. A head with fewer than 100 validation pools
                is reported as &ldquo;not yet evaluable&rdquo;.
              </p>
              <p>
                Metrics: Brier score (primary), log loss, ROC-AUC, expected calibration error over 10 equal-mass bins
                and the reliability diagram over the same bins, with percentile-bootstrap intervals that resample pools.
                A result is published only with at least 200 resolved rows from at least 100 pools, with at least 20
                deaths and 20 survivals; otherwise the site says &ldquo;insufficient sample&rdquo; and makes no
                comparison claim. Calibration is published as forecasts resolve.
              </p>
              <p>
                <strong>Two results, never pooled:</strong> out-of-sample validation on resolved forward rows, and the
                forward committed track record of every forecast on mainnet.
              </p>
              <p>
                <strong>The one pre-registered confirmatory test</strong> runs once, at 2026-12-15 00:00 UTC. It
                compares the Brier score of a trained model with baseline A on the same rows, primary head 72 h with a
                fixed 24 h fallback if the 72 h rows miss the minimum sample. The model &ldquo;beats baseline A&rdquo;
                if and only if the upper bound of the paired 95% interval of the difference is below 0; the interval is
                the wider of the pool bootstrap and the commit-day bootstrap. M0 and any base-rate model are excluded.
                Numbers shown before that time are interim and descriptive and never support a &ldquo;beats baseline
                A&rdquo; claim. If not every committed model file verifies against its hash by 2026-12-15 12:00 UTC, the
                result is reported as a protocol failure.
              </p>
              <p>
                <strong>Result (15 Dec 2026):</strong> M1 beats baseline A on the 24 h fallback head. The 72 h head had
                no eligible rows. On 2,467 rows from 1,935 pools, M1&rsquo;s Brier is 0.057 against 0.079 for baseline
                A, a difference of &minus;0.022 (95% interval &minus;0.028 to &minus;0.015). The hash of the stored
                result is committed on-chain. This is the only comparison claim: M1 is not shown to beat the logistic
                baseline B, and the 72 h and 7-day heads were never tested.
              </p>
              <p>
                Live results are on the{" "}
                <Link to="/track-record" className="text-link underline underline-offset-2">
                  track record
                </Link>{" "}
                page. Survival curves by cohort are on{" "}
                <Link to="/cohorts" className="text-link underline underline-offset-2">
                  cohorts
                </Link>
                .
              </p>
            </Section>

            <Section id="sizing" title="from probability to size">
              <p>
                Sizing is separate from the forecast. It uses the committed 72 h probability of death, cohort loss
                tables from the model, the pool&rsquo;s reserve at t0 and its fee. Losses compound: entry slippage
                shrinks the value held, then the price loss and the exit slippage apply to what is held.
              </p>
              <ul className="list-disc space-y-1 pl-5">
                <li>
                  <strong>expected loss</strong> is the average over both outcomes, dead and alive;
                </li>
                <li>
                  <strong>if it dies</strong> is the loss in a bad death, the 90th percentile of loss given death. It is
                  not a worst case.
                </li>
              </ul>
              <p>
                You give the most you can lose if it dies, and optionally the average loss you accept. The size is the
                largest one that respects both, capped by the pool. With only the first limit the size does not depend
                on the probability; the probability then shows in the expected loss. A base-rate model such as M0 has no
                loss table, so it gets no sizing and no buy. Sizing is a <EstimateTag /> under these stated assumptions;
                it is not advice and is not evaluated by the confirmatory test.
              </p>
            </Section>

            <Section id="limits" title="known limitations">
              <ul className="list-disc space-y-1 pl-5">
                <li>M0&rsquo;s 72 h and 7-day heads are placeholders, not estimates.</li>
                <li>The 7-day head has no out-of-sample validation.</li>
                <li>Samples are small and the minimum-sample thresholds above apply.</li>
                <li>The pilot cohort behind M0 deviates from label L1 in declared ways.</li>
                <li>Scope is two DEXes with a reserve of at least $25,000.</li>
                <li>No sizing with a base-rate model.</li>
                <li>Soft death is a price, liquidity or activity outcome. It is not a scam label.</li>
              </ul>
            </Section>

            <Section id="data" title="data and attribution">
              <p>
                <a className="text-link underline underline-offset-2" href="https://www.coingecko.com/en/api">
                  Data provided by CoinGecko
                </a>
                .{" "}
                <a className="text-link underline underline-offset-2" href="https://www.geckoterminal.com">
                  On-chain data provided by GeckoTerminal
                </a>
                . Probabilities, scores and sizes are Rug Actuary estimates. Not financial advice.
              </p>
            </Section>

            <Receipts />
          </article>
        </div>
      </div>
    </>
  );
}

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="scroll-mt-6 space-y-3 text-base">
      <h2 id={`${id}-title`} className="text-lg font-extrabold tracking-tight">
        {title}
      </h2>
      {children}
    </section>
  );
}

function Receipts() {
  const tr = useQuery(trackRecordQuery);
  const api = tr.data?.protocol ?? null;
  const live = api
    ? {
        tx_sig: api.tx_sig,
        explorer_url: api.explorer_url,
        block_time: api.block_time,
        protocol_hash: api.protocol_hash,
        model_hash: api.model_hash,
        slot: api.slot,
      }
    : {
        ...PROTOCOL_FALLBACK,
        explorer_url: `https://solscan.io/tx/${PROTOCOL_FALLBACK.tx_sig}`,
      };
  const synthetic = tr.data?.mode === "fixtures";
  return (
    <section id="receipts" aria-labelledby="receipts-title" className="scroll-mt-6 space-y-3 text-base">
      <h2 id="receipts-title" className="text-lg font-extrabold tracking-tight">
        on-chain receipts
      </h2>
      <p>
        The SHA-256 of the protocol file and the hash of the M0 model were committed together in one Memo transaction on
        Solana mainnet before any forecast. Forecasts and outcomes are committed in batches after that; see the{" "}
        <Link to="/track-record" className="text-link underline underline-offset-2">
          track record
        </Link>
        .
      </p>
      {tr.isPending ? (
        <div className="h-48 animate-pulse rounded-lg border-2 bg-surface" aria-hidden />
      ) : (
        <div className="rounded-lg border-2 border-border bg-surface p-5 shadow-sticker-ink">
          {tr.isError && (
            <p role="note" className="mb-3 text-xs text-muted">
              Live values could not be loaded; these are the values recorded in the project README.
            </p>
          )}
          {synthetic && (
            <p role="note" className="mb-3 text-xs text-muted">
              Synthetic demo values: nothing here was committed on Solana.
            </p>
          )}
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
            <dt className="text-muted">protocol sha256</dt>
            <dd className="font-mono text-xs break-all">{live.protocol_hash ?? "—"}</dd>
            <dt className="text-muted">M0 model hash</dt>
            <dd className="font-mono text-xs break-all">{live.model_hash ?? "—"}</dd>
            <dt className="text-muted">committed</dt>
            <dd className="font-mono text-xs">{fmtUtc(live.block_time)}</dd>
            {live.slot !== null && (
              <>
                <dt className="text-muted">slot</dt>
                <dd className="font-mono text-xs">{live.slot}</dd>
              </>
            )}
            <dt className="text-muted">transaction</dt>
            <dd className="text-xs">
              {live.explorer_url ? (
                <a
                  href={live.explorer_url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex min-h-8 items-center gap-1 text-link underline underline-offset-2"
                >
                  <span className="font-mono break-all">{live.tx_sig}</span>
                  <span className="sr-only">(opens Solscan in a new tab)</span>
                  <ExternalLink aria-hidden className="size-3 shrink-0" />
                </a>
              ) : (
                <span className="font-mono break-all">{live.tx_sig ?? "—"}</span>
              )}
            </dd>
          </dl>
        </div>
      )}
    </section>
  );
}
