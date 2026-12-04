/**
 * First-party Blink preview: renders our public Solana Action the way a third-party Blink client does (dial.to is
 * down). It only reads the Action GET URL and parses it with the Actions spec schema; buttons POST to the hrefs the
 * Action returns. Wallet code loads lazily, and only when the Action is not disabled.
 */
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { lazy, Suspense, useState } from "react";
import { CopyCommand } from "@/components/copy-command";
import { Card } from "@/components/token/ui";
import { Button } from "@/components/ui/button";
import {
  type ActionGetResponse,
  actionUrlOf,
  buttonsOf,
  fetchActionGet,
  sameOriginUrl,
  solanaActionUri,
} from "@/lib/blink/action-client";
import { shouldRetry } from "@/lib/retry";
import { ActionControls } from "./action-controls";

const loadActions = () => import("./blink-actions");
const BlinkActions = lazy(loadActions);

const SKELETON = "animate-pulse rounded-md border-2 border-border bg-surface-2 motion-reduce:animate-none";

function CardShell({ host, children }: { host: string; children: React.ReactNode }) {
  return (
    <Card shadow="cyan" aria-label="Blink" className="w-full max-w-md">
      <p className="mb-3 flex items-center justify-between gap-2 font-mono text-xs text-muted">
        <span>{host}</span>
        <span className="rounded-full border-2 border-border px-2 py-0.5">solana action</span>
      </p>
      {children}
    </Card>
  );
}

function Loaded({ meta, actionUrl, origin }: { meta: ActionGetResponse; actionUrl: string; origin: string }) {
  const buttons = buttonsOf(meta, actionUrl);
  const [armed, setArmed] = useState(false);
  const disabled = meta.disabled === true;
  return (
    <>
      {sameOriginUrl(meta.icon, origin) ? (
        <img
          src={meta.icon}
          alt={`odds card: ${meta.title}`}
          width={1080}
          height={1080}
          className="aspect-square w-full rounded-md border-2 border-border bg-surface-2"
        />
      ) : (
        <div className="grid aspect-square w-full place-items-center rounded-md border-2 border-dashed border-border p-4 text-center text-sm text-muted">
          icon not shown: it is served from another origin.
        </div>
      )}
      <h2 className="mt-4 text-lg font-extrabold tracking-tight">{meta.title}</h2>
      <p className="mt-2 text-sm">{meta.description}</p>
      {meta.error ? (
        <p
          role="alert"
          className="mt-3 rounded-md border-2 border-border bg-surface-2 p-3 text-sm font-bold text-risk-high"
        >
          {meta.error.message}
        </p>
      ) : null}
      <div className="mt-4">
        {disabled ? (
          <ActionControls buttons={buttons} disabled />
        ) : armed ? (
          <Suspense fallback={<ActionControls buttons={buttons} disabled />}>
            <BlinkActions actionUrl={actionUrl} buttons={buttons} />
          </Suspense>
        ) : (
          // Wallet code (~25 KB gz) loads on intent only: preloaded on hover/focus, mounted on click.
          <div className="space-y-3">
            <ActionControls buttons={buttons} disabled />
            <Button
              type="button"
              className="min-h-11 w-full"
              onPointerEnter={() => void loadActions()}
              onFocus={() => void loadActions()}
              onClick={() => setArmed(true)}
            >
              use this blink with a wallet
            </Button>
          </div>
        )}
      </div>
    </>
  );
}

export function BlinkCard({ mint }: { mint: string }) {
  const origin = window.location.origin;
  const host = window.location.host;
  const actionUrl = actionUrlOf(origin, mint);
  const q = useQuery({
    queryKey: ["blink", actionUrl],
    queryFn: () => fetchActionGet(actionUrl),
    retry: (n, e) => shouldRetry(n, e) && n < 1,
  });

  return (
    <div className="grid gap-8 lg:grid-cols-[minmax(0,28rem)_minmax(0,1fr)]">
      <CardShell host={host}>
        {q.isPending ? (
          <div role="status" aria-label="Loading the action">
            <div className={`${SKELETON} aspect-square w-full`} />
            <div className={`${SKELETON} mt-4 h-6 w-2/3`} />
            <div className={`${SKELETON} mt-2 h-16 w-full`} />
            <div className={`${SKELETON} mt-4 h-11 w-full`} />
          </div>
        ) : q.isError ? (
          <div role="alert" className="space-y-3 text-sm">
            <p className="font-bold text-risk-high">
              could not load the action: {q.error instanceof Error ? q.error.message : "unknown error."}
            </p>
            <p>check the link, or open the full risk report for this token.</p>
            <Button type="button" className="min-h-11" onClick={() => void q.refetch()}>
              try again
            </Button>
          </div>
        ) : (
          <Loaded meta={q.data} actionUrl={actionUrl} origin={origin} />
        )}
      </CardShell>

      <section aria-labelledby="blink-how" className="max-w-xl space-y-3 text-sm">
        <h2 id="blink-how" className="text-base font-extrabold tracking-tight">
          how this is rendered
        </h2>
        <p>
          rendered by {host} from its public Solana Action; any Blink client reads the same endpoint. this page only
          reads the action's GET metadata and posts your address to the buttons' links, like a third-party client.
        </p>
        <CopyCommand command={solanaActionUri(actionUrl)} label="solana-action url" />
        <p className="text-muted">
          the server returns an unsigned transaction capped at the max size; you sign in your own wallet. Rug Actuary
          estimate, not financial advice.
        </p>
        <p>
          <Link
            to="/t/$mint"
            params={{ mint }}
            className="inline-flex min-h-11 items-center text-link underline underline-offset-2"
          >
            full risk report for this token
          </Link>
        </p>
      </section>
    </div>
  );
}
