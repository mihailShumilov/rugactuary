import { formatUsd, HEAD_LABEL, type WalletResponse, type WalletRow } from "@rug-actuary/core";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Attribution } from "@/components/attribution";
import { AddressChip, Card, CardTitle, EstimateTag, ModeBanner, Sticker } from "@/components/token/ui";
import { Button } from "@/components/ui/button";
import { fmtUtc } from "@/lib/format";
import { MINT_RE } from "@/lib/mint";
import { walletErrorHelp, walletQuery } from "@/lib/wallet-api";
import { AddressForm } from "./address-form";

type Head = keyof typeof HEAD_LABEL;

export function PrivacyLine() {
  return (
    <p className="mt-4 text-xs text-muted">
      we don't store your address. lookups are cached for 60 seconds, nothing else.
    </p>
  );
}

/** Same bands as `riskOf` (components/token/ui.tsx), in the text colors that are legible on a plain card. */
function riskCell(p: number) {
  const [word, text] =
    p < 0.1
      ? ["low death risk", "text-risk-low"]
      : p < 0.3
        ? ["elevated death risk", "text-risk-mid"]
        : ["high death risk", "text-risk-high"];
  return { word, text };
}

const pct = (p: number) => `${Math.round(p * 100)}%`;
const usd = (v: number | null) => (v === null ? "—" : formatUsd(v));
const symbolOf = (r: WalletRow) => r.symbol ?? "unknown";

function headsOf(rows: readonly WalletRow[]): Head[] {
  const set = new Set<Head>();
  for (const r of rows) if (r.status === "ok" && r.h !== null) set.add(r.h);
  return [...set].sort((a, b) => a - b);
}

/** Skeleton as tall as a typical result (headline card, a few holdings), so the footer does not jump. */
function Skeleton() {
  const box = "animate-pulse rounded-lg border-2 border-border bg-surface-2 motion-reduce:animate-none md:rounded-xl";
  return (
    <div role="status" aria-label="Loading the wallet" className="min-h-[80dvh] space-y-6">
      <div className={`${box} h-48 max-w-3xl`} />
      <div className={`${box} h-96`} />
    </div>
  );
}

function Notice({ title, children, alert }: { title: string; children: React.ReactNode; alert?: boolean }) {
  return (
    <div className="min-h-[80dvh]">
      <Card shadow="pink" role={alert ? "alert" : undefined} className="max-w-3xl">
        <Sticker>{title}</Sticker>
        <div className="mt-4 space-y-3 text-base">{children}</div>
      </Card>
    </div>
  );
}

export function WalletPage({ address }: { address: string }) {
  const valid = MINT_RE.test(address);
  const q = useQuery({ ...walletQuery(address), enabled: valid });
  return (
    <>
      <ModeBanner generatedAt={q.data?.generated_at} />
      <div className="mx-auto max-w-content px-4 py-8 md:px-6 md:py-12">
        <div className="mb-6">
          <h1 className="text-xl font-extrabold tracking-tight md:text-2xl">which of my bags might die?</h1>
          <div className="mt-2">
            <AddressChip address={address} valid={valid} />
          </div>
        </div>
        {!valid ? (
          <Notice title="bad address">
            <p>that doesn't look like a solana address (32 to 44 base58 characters).</p>
            <AddressForm />
          </Notice>
        ) : q.isPending ? (
          <Skeleton />
        ) : q.isError ? (
          <ErrorNotice error={q.error} onRetry={() => void q.refetch()} />
        ) : (
          <Result data={q.data} />
        )}
      </div>
    </>
  );
}

function ErrorNotice({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const h = walletErrorHelp(error);
  return (
    <Notice title={h.title} alert>
      <p>{h.message}</p>
      <p className="text-sm text-muted">{h.next}</p>
      <Button type="button" variant="outline" onClick={onRetry}>
        try again
      </Button>
      <div className="border-t-2 border-dashed border-border pt-4">
        <AddressForm />
      </div>
    </Notice>
  );
}

function Result({ data }: { data: WalletResponse }) {
  const tracked = data.rows.filter((r) => r.status === "ok");
  const rest = data.rows.filter((r) => r.status !== "ok");
  const heads = headsOf(data.rows);
  const horizon = heads.map((h) => HEAD_LABEL[h]).join(" / ");
  return (
    <div className="space-y-6 md:space-y-8">
      {data.totals.tracked === 0 ? (
        <Empty data={data} />
      ) : (
        <Card tone="ink" shadow="pink" className="max-w-3xl">
          <Sticker>{`${data.totals.tracked} tracked ${data.totals.tracked === 1 ? "holding" : "holdings"}`}</Sticker>
          <p className="mt-4 text-base">expected loss across your tracked long-tail holdings</p>
          <p className="text-4xl font-extrabold tracking-tight md:text-5xl">
            <span className="font-mono tabular-nums">{formatUsd(data.totals.el_usd)}</span>
          </p>
          <p className="mt-2 text-lg font-bold">
            if they all die: <span className="font-mono tabular-nums">{formatUsd(data.totals.tail_usd)}</span>
          </p>
          <p className="mt-3 text-sm">
            horizon: a token counts as dead if it is {horizon}. tracked value{" "}
            <span className="font-mono tabular-nums">{formatUsd(data.totals.tracked_value_usd)}</span>. both numbers are
            shown together: a small expected loss does not cap the bad case.
          </p>
          <EstimateTag className="mt-2 block text-on-ink" />
        </Card>
      )}

      {tracked.length > 0 ? <TrackedList rows={tracked} /> : null}

      <Card>
        <CardTitle>what we cover</CardTitle>
        <p className="mt-1 text-sm text-muted">
          we only forecast new PumpSwap and Meteora DAMM v2 pools that we discovered ourselves. most holdings will show
          up as "not tracked", and that says nothing about how risky they are.{" "}
          <Link to="/track-record" className="text-link underline underline-offset-2">
            track record
          </Link>
        </p>
        <RestList rows={rest} />
      </Card>

      <div className="space-y-2">
        <p className="text-xs text-muted">
          {data.total_holdings > data.rows.length
            ? `showing the top ${data.rows.length} of ${data.total_holdings} holdings by value. `
            : ""}
          {data.fetched_at ? `holdings fetched ${fmtUtc(data.fetched_at)}. ` : ""}
          {data.synthetic ? "synthetic demo wallet: holdings are invented. " : ""}
        </p>
        <Attribution />
        <PrivacyLine />
        <div className="max-w-xl pt-2">
          <AddressForm />
        </div>
      </div>
    </div>
  );
}

function Empty({ data }: { data: WalletResponse }) {
  return (
    <Card shadow="cyan" className="max-w-3xl">
      <Sticker>nothing tracked</Sticker>
      <p className="mt-4 text-base">
        {data.rows.length === 0
          ? "we found no long-tail token holdings in this wallet."
          : `none of this wallet's ${data.total_holdings} holdings is a token we forecast.`}
      </p>
      <p className="mt-2 text-sm text-muted">
        that is the common case: we only cover new PumpSwap and Meteora DAMM v2 pools we discovered ourselves. no number
        here does not mean safe. paste a token address to check one directly.
      </p>
      <Link to="/" className="mt-3 inline-block text-sm text-link underline underline-offset-2">
        check a token
      </Link>
    </Card>
  );
}

function TrackedList({ rows }: { rows: readonly WalletRow[] }) {
  return (
    <section aria-labelledby="tracked-h">
      <h2 id="tracked-h" className="text-lg font-extrabold tracking-tight">
        tracked holdings, most expected loss first
      </h2>
      <p className="mt-1 text-sm text-muted">
        expected loss is probability times the loss if it dies. <EstimateTag />
      </p>

      <ul className="mt-4 space-y-4 md:hidden">
        {rows.map((r) => {
          const risk = r.p_death === null ? null : riskCell(r.p_death);
          return (
            <li key={r.mint}>
              <Card className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-lg font-extrabold">{symbolOf(r)}</span>
                  <TokenChip mint={r.mint} />
                </div>
                <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                  <Stat label="value" value={usd(r.value_usd)} />
                  <div>
                    <dt className="text-muted">{r.h ? HEAD_LABEL[r.h] : "dead"}</dt>
                    <dd className={`font-bold ${risk?.text ?? ""}`}>
                      <span className="font-mono tabular-nums">{r.p_death === null ? "—" : pct(r.p_death)}</span>{" "}
                      {risk?.word}
                    </dd>
                  </div>
                  <Stat label="expected loss" value={usd(r.el_usd)} />
                  <Stat label="if it dies" value={usd(r.tail_usd)} />
                </dl>
                {r.note ? <p className="text-sm text-muted">{r.note}</p> : null}
              </Card>
            </li>
          );
        })}
      </ul>

      <div className="mt-4 hidden overflow-x-auto rounded-xl border-2 border-border bg-surface md:block">
        <table className="w-full text-left text-sm">
          <caption className="sr-only">Tracked holdings ranked by expected loss. Rug Actuary estimate.</caption>
          <thead className="border-b-2 border-border bg-surface-2">
            <tr>
              <th scope="col" className="px-4 py-3">
                token
              </th>
              <th scope="col" className="px-4 py-3 text-right">
                value
              </th>
              <th scope="col" className="px-4 py-3">
                chance it is dead
              </th>
              <th scope="col" className="px-4 py-3 text-right">
                expected loss
              </th>
              <th scope="col" className="px-4 py-3 text-right">
                if it dies
              </th>
              <th scope="col" className="px-4 py-3">
                note
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const risk = r.p_death === null ? null : riskCell(r.p_death);
              return (
                <tr key={r.mint} className="border-b border-border last:border-b-0 align-top">
                  <th scope="row" className="px-4 py-3">
                    <div className="font-extrabold">{symbolOf(r)}</div>
                    <TokenChip mint={r.mint} />
                  </th>
                  <td className="px-4 py-3 text-right font-mono tabular-nums">{usd(r.value_usd)}</td>
                  <td className={`px-4 py-3 font-bold ${risk?.text ?? ""}`}>
                    <span className="font-mono tabular-nums">{r.p_death === null ? "—" : pct(r.p_death)}</span>{" "}
                    {risk?.word}
                    <div className="font-normal text-muted">{r.h ? HEAD_LABEL[r.h] : ""}</div>
                  </td>
                  <td className="px-4 py-3 text-right font-mono tabular-nums">{usd(r.el_usd)}</td>
                  <td className="px-4 py-3 text-right font-mono tabular-nums">{usd(r.tail_usd)}</td>
                  <td className="max-w-64 px-4 py-3 text-muted">{r.note ?? ""}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-muted">{label}</dt>
      <dd className="font-mono font-bold tabular-nums">{value}</dd>
    </div>
  );
}

/** Address chip plus a link to our own token page. */
function TokenChip({ mint }: { mint: string }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <AddressChip address={mint} kind="token" />
      <Link
        to="/t/$mint"
        params={{ mint }}
        className="text-sm text-link underline underline-offset-2"
        aria-label={`Open the risk report for ${mint}`}
      >
        report
      </Link>
    </span>
  );
}

const STATUS_WORD: Record<WalletRow["status"], string> = {
  ok: "tracked",
  out_of_scope: "out of scope",
  no_forecast: "no forecast yet",
  not_tracked: "not tracked",
};

function RestList({ rows }: { rows: readonly WalletRow[] }) {
  if (rows.length === 0) return null;
  return (
    <details className="mt-4 rounded-md border-2 border-border">
      <summary className="cursor-pointer px-4 py-3 text-sm font-bold">
        not tracked or no forecast ({rows.length})
      </summary>
      <ul className="divide-y divide-border border-t-2 border-border">
        {rows.map((r) => (
          <li
            key={r.mint}
            className="flex flex-col gap-1 px-4 py-3 text-sm sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-extrabold">{symbolOf(r)}</span>
              <AddressChip address={r.mint} kind="token" />
              <span className="rounded-full border-2 border-border px-2 text-xs font-bold">
                {STATUS_WORD[r.status]}
              </span>
            </div>
            <div className="text-muted sm:text-right">
              <span className="font-mono tabular-nums">{usd(r.value_usd)}</span>
              {r.note ? ` · ${r.note}` : ""}
            </div>
          </li>
        ))}
      </ul>
    </details>
  );
}
