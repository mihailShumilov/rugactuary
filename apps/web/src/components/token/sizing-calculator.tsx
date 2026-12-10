import {
  ESTIMATE_LABEL,
  formatFeePct,
  formatPctInt,
  formatPDeath,
  formatUsd,
  levelVerdict,
  MAX_BUDGET_USD,
  MAX_ESTIMATE_AGE_S,
  type SizingView,
} from "@rug-actuary/core";
import { useQueries, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { CappedBuy } from "@/components/wallet/capped-buy";
import { type OkReport, sizeQuery } from "@/lib/token-api";
import { ShareCardPreview } from "./share-card";
import { Card, CardTitle, InfoPop } from "./ui";

/** Presets for T, the max loss if it dies. */
const PRESETS = [10, 25, 50] as const;
/**
 * Presets for B, the optional average loss, as shares of the max loss T: each shows the size it would give. Fixed
 * shares of T (not of this token's own expected loss), so the same preset gives a riskier token a smaller size.
 */
const B_SHARES = [0.1, 0.2] as const;
const bPresetsFor = (t: number) => B_SHARES.map((f) => Math.max(1, Math.round(t * f)));
const usd2 = (x: number) => (x >= 10_000 ? formatUsd(x) : `$${x.toFixed(2)}`);
const MAX_AGE_H = MAX_ESTIMATE_AGE_S / 3600;

type Avail = Extract<SizingView, { available: true }>;

function shareUrl(report: OkReport): string {
  const h = report.heads.find((x) => x.h === report.primary_h);
  const pct = h ? formatPDeath(h.p_death) : "?";
  const text = `${pct} chance this token is ${h?.end_state ?? "dead"} (Rug Actuary estimate, not financial advice)`;
  return `https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(`${window.location.origin}/t/${report.mint}`)}`;
}

/** The token's Solana Action rendered as a Blink on this site (/blink/:mint). */
function BlinkLink({ mint }: { mint: string }) {
  return (
    <Link
      to="/blink/$mint"
      params={{ mint }}
      className="inline-flex min-h-11 items-center text-sm text-link underline underline-offset-2"
    >
      see it as a blink
    </Link>
  );
}

/** Valid T: a number in [1, MAX]. Valid B: empty (not set) or a number in [1, MAX]. */
const inRange = (v: string) => v.trim() !== "" && Number(v) >= 1 && Number(v) <= MAX_BUDGET_USD;

/**
 * Which limit sets S*, said plainly (ADR 005 rev. 2). A position can lose at most itself, so under the max-loss rule
 * S* = T whatever P(death) is: the odds show in the expected loss, not in the size.
 */
function bindingNote(s: Avail): string {
  if (s.s_star === 0) return "no size fits these limits, so the answer is $0.";
  if (s.binding === "cap")
    return `the pool cap sets this size (2% of the pool, ${usd2(s.s_cap)}): your limits would allow more.`;
  if (s.binding === "el") return "your average-loss limit sets this size: it is tighter than your max loss if it dies.";
  const share = formatPctInt(s.tail_at_s_star / s.s_star);
  return (
    "your max loss sets this size: the most you can lose is what you put in, so the size equals your max loss " +
    `whatever the odds. a bad death (90th pct) takes about ${share} of it. the odds of death show in the expected ` +
    "loss, not in the size."
  );
}

/** "how much should I ape?" Max loss if it dies in (plus an optional average-loss limit), S* out, EL next to Tail. */
export function SizingCalculator({ report, xray }: { report: OkReport; xray: boolean }) {
  const tId = useId();
  const bId = useId();
  const [tDraft, setTDraft] = useState(String(report.sizing.tail_limit_usd));
  const [bDraft, setBDraft] = useState(report.sizing.el_limit_usd === null ? "" : String(report.sizing.el_limit_usd));
  const [limits, setLimits] = useState({ t: report.sizing.tail_limit_usd, b: report.sizing.el_limit_usd });
  const tValid = inRange(tDraft);
  const bValid = bDraft.trim() === "" || inRange(bDraft);
  const initial = limits.t === report.sizing.tail_limit_usd && limits.b === report.sizing.el_limit_usd;
  const q = useQuery({
    ...sizeQuery(report.mint, limits.t, limits.b),
    ...(initial ? { initialData: report.sizing } : {}),
  });
  const s = q.data;

  const applyT = (n: number) => {
    setTDraft(String(n));
    setLimits((l) => ({ ...l, t: n }));
  };
  const applyB = (n: number | null) => {
    setBDraft(n === null ? "" : String(n));
    setLimits((l) => ({ ...l, b: n }));
  };
  // The size each average-loss preset would give at the current max loss (same endpoint, no new math).
  const bPresets = [...new Set(bPresetsFor(limits.t))];
  const bSizes = useQueries({ queries: bPresets.map((b) => sizeQuery(report.mint, limits.t, b)) });
  const sizedHead = s?.available ? report.heads.find((x) => x.h === s.head) : undefined;
  const headP = sizedHead?.p_death ?? null;
  // Interim level record of the head that drives the size: warn when its number has understated the risk.
  const runsLow = sizedHead?.level_record && headP !== null ? levelVerdict(sizedHead.level_record, headP) : null;

  return (
    <Card shadow="cyan" aria-labelledby="size-title">
      <CardTitle id="size-title">how much should I ape?</CardTitle>
      <form
        className="mt-4 grid gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (tValid && bValid) setLimits({ t: Number(tDraft), b: bDraft.trim() === "" ? null : Number(bDraft) });
        }}
      >
        <div>
          <label htmlFor={tId} className="text-sm font-bold">
            max I can lose if it dies (usd)
          </label>
          <input
            id={tId}
            inputMode="decimal"
            value={tDraft}
            onChange={(e) => setTDraft(e.target.value)}
            aria-invalid={!tValid}
            aria-describedby={`${tId}-hint`}
            className="mt-1 h-12 w-full rounded-md border-2 border-border bg-surface px-4 font-mono text-base"
          />
          <p id={`${tId}-hint`} className="mt-1 text-xs text-muted">
            between $1 and {formatUsd(MAX_BUDGET_USD)}. you can never lose more than you put in, so this caps the size.
            network fees and ~0.002 SOL token-account rent come on top.
          </p>
        </div>
        <div>
          <label htmlFor={bId} className="text-sm font-bold">
            average loss I'm ok with (optional)
          </label>
          <input
            id={bId}
            inputMode="decimal"
            value={bDraft}
            placeholder="not set"
            onChange={(e) => setBDraft(e.target.value)}
            aria-invalid={!bValid}
            aria-describedby={`${bId}-hint`}
            className="mt-1 h-12 w-full rounded-md border-2 border-border bg-surface px-4 font-mono text-base"
          />
          <p id={`${bId}-hint`} className="mt-1 text-xs text-muted">
            leave empty to size on max loss only. if set, expected loss stays under it too, so the odds shrink the size:
            a riskier token gets a smaller one. try one (10% or 20% of your max loss):
          </p>
          <fieldset className="mt-2 flex min-w-0 flex-wrap items-center gap-2 border-0 p-0">
            <legend className="sr-only">average loss presets</legend>
            {bPresets.map((n, i) => {
              const r = bSizes[i]?.data;
              const size = r?.available ? ` → size ${usd2(r.s_star)}` : "";
              return (
                <Button
                  key={n}
                  type="button"
                  variant={limits.b === n ? "default" : "secondary"}
                  size="sm"
                  className="min-h-11"
                  aria-pressed={limits.b === n}
                  onClick={() => applyB(n)}
                >
                  ${n}
                  {size}
                </Button>
              );
            })}
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="min-h-11"
              aria-pressed={limits.b === null}
              onClick={() => applyB(null)}
            >
              not set
            </Button>
          </fieldset>
        </div>
        <Button type="submit" size="lg" disabled={!tValid || !bValid} className="sm:justify-self-start">
          size it
        </Button>
      </form>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted">max loss:</span>
        {PRESETS.map((n) => (
          <Button key={n} type="button" variant="secondary" size="sm" onClick={() => applyT(n)}>
            ${n}
          </Button>
        ))}
      </div>

      <div aria-live="polite" className="mt-6">
        {q.isError ? (
          <p role="alert">couldn't size those limits. {q.error.message} try again.</p>
        ) : !s ? (
          <div role="status" aria-label="Sizing loading" className="h-40 animate-pulse rounded-md bg-surface-2" />
        ) : s.available ? (
          <div>
            {s.stale ? (
              <p role="status" className="mb-4 rounded-md border-2 border-dashed border-border p-3 text-sm font-bold">
                stale: the latest {ESTIMATE_LABEL} is {Math.floor(s.age_s / 3600)} h old (limit {MAX_AGE_H} h). these
                numbers are as of t0, for reference only; no capped buy until a fresh one is committed.
              </p>
            ) : null}
            <p className="text-lg font-extrabold leading-snug" data-testid="sizing-lead">
              expected loss <span className="whitespace-nowrap font-mono">≈ {usd2(s.el_at_s_star)}</span> of your{" "}
              {usd2(s.tail_limit_usd)}
              {headP === null ? "" : ` · ${formatPDeath(headP)} death odds within ${s.head} h`}
            </p>
            <p className="mt-1 text-xs text-muted">{ESTIMATE_LABEL}. the odds drive this number, not the size.</p>
            {runsLow?.verdict === "too_low" ? (
              <p role="note" className="mt-3 rounded-md border-2 border-risk-high p-3 text-sm font-bold">
                careful: tokens at this level have died more often than the number says (about{" "}
                {formatPctInt(runsLow.rate)} so far, interim). this expected loss is likely too low; the max loss above
                still caps what you can lose.
              </p>
            ) : null}
            <dl className="mt-4 grid gap-4 sm:grid-cols-3">
              <div>
                <dt className="text-sm text-muted">expected loss</dt>
                <dd className="font-mono text-xl font-medium">{usd2(s.el_at_s_star)}</dd>
                <dd className="text-xs text-muted">
                  {s.el_limit_usd === null ? "no limit set" : `limit ${usd2(s.el_limit_usd)}`} · uses the {s.head} h
                  odds
                </dd>
              </div>
              <div>
                <dt className="text-sm text-muted">
                  in a bad death (90th pct) <span className="whitespace-nowrap">you lose ≈</span>
                </dt>
                <dd className="font-mono text-xl font-medium">{usd2(s.tail_at_s_star)}</dd>
                <dd className="text-xs text-muted">limit {usd2(s.tail_limit_usd)}</dd>
              </div>
              <div>
                <dt className="text-sm text-muted">ape up to (capped at your max loss)</dt>
                <dd className="font-mono text-xl font-medium">
                  {usd2(s.s_star)}
                  <span className="ml-2 align-middle">
                    <InfoPop label="Max size (S*)">
                      <p>
                        Largest position up to your max loss of {usd2(s.tail_limit_usd)} (you can never lose more than
                        you put in)
                        {s.el_limit_usd === null ? "" : ` and whose expected loss stays within ${usd2(s.el_limit_usd)}`}
                        , capped at {usd2(s.s_cap)} (2% of the pool).
                      </p>
                      <p>Reserve at t0: {formatUsd(s.reserve_t0)} (CoinGecko pools/multi snapshot).</p>
                    </InfoPop>
                  </span>
                </dd>
              </div>
            </dl>
            <p className="mt-3 text-sm">
              expected loss {usd2(s.el_at_s_star)} · in a bad death (90th pct){" "}
              <span className="whitespace-nowrap">you lose ≈ {usd2(s.tail_at_s_star)}</span> ({ESTIMATE_LABEL})
            </p>
            <p className="mt-2 text-sm" data-testid="sizing-binding">
              {bindingNote(s)}
            </p>
            <ul className="mt-3 list-disc space-y-1 pl-5 text-xs text-muted">
              <li>
                {s.method}: slippage from the pool reserve, fee {formatFeePct(s.fee)}
                {s.fee_assumed ? " (assumed: the pool's fee is not in our data, so the dex default is used)" : ""}. exit
                priced {s.exit_at_death} when it dies.
              </li>
              <li>probability used: the {s.head} h head.</li>
              {s.losses_adjusted ? (
                <li>loss estimates were adjusted so the loss given death is never below a survivor's loss.</li>
              ) : null}
            </ul>
            {/* Stable slot for the capped buy (ADR 008): the lazy wallet panel, or a disabled button. */}
            <div data-slot="buy" className="mt-5 border-t-2 border-dashed border-border pt-4">
              {s.stale ? (
                <Button type="button" disabled title="The estimate is stale, so no capped buy">
                  ape (capped), estimate is stale
                </Button>
              ) : s.buy_block !== null ? (
                <div>
                  <Button type="button" disabled title={s.buy_block}>
                    ape (capped), not offered
                  </Button>
                  <p className="mt-2 text-sm" data-testid="buy-block">
                    {s.buy_block}
                  </p>
                </div>
              ) : s.s_star > 0 ? (
                <CappedBuy
                  mint={report.mint}
                  limits={{ maxLossUsd: limits.t, avgLossUsd: limits.b }}
                  expectedSStar={s.s_star}
                  variant="inline"
                />
              ) : (
                <Button type="button" disabled title="No size fits these limits, so no capped buy">
                  ape (capped), no size fits
                </Button>
              )}
            </div>
            <div className="mt-5 flex flex-col items-stretch gap-5 sm:flex-row sm:flex-wrap sm:items-center">
              <Button asChild variant="outline">
                <a href={shareUrl(report)} target="_blank" rel="noreferrer">
                  share my odds card on X
                </a>
              </Button>
              <BlinkLink mint={report.mint} />
              <ShareCardPreview report={report} />
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <p className="rounded-md border-2 border-dashed border-border p-4 text-sm">{s.reason}</p>
            {report.losses.caveat ? (
              <p className="text-sm text-muted" data-testid="loss-caveat">
                no loss figures yet: the base-rate model counts a pool that dies by going quiet or by losing its
                liquidity as almost no loss, so its expected loss would look far too small. loss figures and sizing come
                with the first trained model.
              </p>
            ) : null}
            <Button type="button" disabled title="No max size, so no capped buy">
              ape (capped), unavailable
            </Button>
            <p className="text-sm">
              <BlinkLink mint={report.mint} />
            </p>
          </div>
        )}
      </div>
      {xray ? (
        <p className="mt-4 rounded-md border-2 border-dashed border-border p-2 font-mono text-xs text-muted">
          x-ray: sizing is computed by core sizeFromPrediction from the committed p of the {report.model.loss_head} h
          head, the model's loss tables ({report.model.hash.slice(0, 12)}…) and the reserve at t0. size = largest S with
          Tail(S) ≤ max loss{limits.b === null ? "" : " and EL(S) ≤ average loss"}, at most S_cap.
        </p>
      ) : null}
    </Card>
  );
}
