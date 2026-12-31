/**
 * Small presentational pieces of the "Holo Sticker Drop" skin. Restyling means changing these and the tokens in
 * styles/app.css, not the screens.
 */
import { RISK_BANDS, riskBand, riskWord, shortAddress } from "@rug-actuary/core";
import { useQuery } from "@tanstack/react-query";
import { Check, Copy, ExternalLink, Info } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { fetchHealth } from "@/lib/api";
import { cn } from "@/lib/utils";

export function Card({
  tone = "plain",
  shadow = "none",
  className,
  children,
  ...rest
}: {
  tone?: "plain" | "ink";
  shadow?: "pink" | "cyan" | "none";
  className?: string;
  children: ReactNode;
} & Omit<React.ComponentProps<"section">, "className" | "children">) {
  return (
    <section
      {...rest}
      className={cn(
        "rounded-lg border-2 border-border p-4 md:p-6 md:rounded-xl",
        tone === "ink" ? "bg-ink text-on-ink" : "bg-surface text-text",
        shadow === "pink" && "shadow-sticker-pink-sm md:shadow-sticker-pink",
        shadow === "cyan" && "shadow-sticker-cyan-sm md:shadow-sticker-cyan",
        className,
      )}
    >
      {children}
    </section>
  );
}

/** Rotated yellow label. Ink text on yellow in both themes. */
export function Sticker({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span
      className={cn(
        "sticker-settle inline-block -rotate-3 rounded-md border-2 border-sticker-ink bg-sticker-yellow px-3 py-1 text-sm font-extrabold text-ink",
        className,
      )}
    >
      {children}
    </span>
  );
}

export function CardTitle({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <h2 id={id} className="text-lg font-extrabold tracking-tight">
      {children}
    </h2>
  );
}

/** One-sentence takeaway above a chart / table. */
export function Takeaway({ children }: { children: ReactNode }) {
  return <p className="mt-1 text-sm text-muted">{children}</p>;
}

export function EstimateTag({ className }: { className?: string }) {
  return <span className={cn("font-mono text-xs text-muted", className)}>Rug Actuary estimate</span>;
}

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      aria-label={done ? "Copied" : label}
      className="inline-grid size-8 place-items-center rounded-full border-2 border-border bg-surface hover:bg-surface-2"
      onClick={() => {
        void navigator.clipboard
          ?.writeText(text)
          .then(() => {
            setDone(true);
            setTimeout(() => setDone(false), 1500);
          })
          .catch(() => setDone(false));
      }}
    >
      {done ? <Check aria-hidden className="size-4" /> : <Copy aria-hidden className="size-4" />}
    </button>
  );
}

/** `Ab12…xY9z` with copy and Solscan link. */
export function AddressChip({
  address,
  kind = "account",
  valid = true,
}: {
  address: string;
  kind?: "account" | "token";
  /** False for text that is not an address: no copy button and no explorer link. */
  valid?: boolean;
}) {
  return (
    <span className="inline-flex items-center gap-2">
      <code className="rounded-full border-2 border-border bg-surface px-3 py-1 font-mono text-sm" title={address}>
        {valid ? shortAddress(address) : address.length > 24 ? `${address.slice(0, 22)}…` : address}
      </code>
      {valid ? <CopyButton text={address} label="Copy address" /> : null}
      {valid ? (
        <a
          className="inline-grid size-8 place-items-center rounded-full border-2 border-border bg-surface hover:bg-surface-2"
          href={`https://solscan.io/${kind}/${address}`}
          target="_blank"
          rel="noreferrer"
          aria-label="Open in Solscan"
        >
          <ExternalLink aria-hidden className="size-4" />
        </a>
      ) : null}
    </span>
  );
}

/** Per-number Data X-ray popover (native `popover`: light dismiss, Escape, top layer). */
export function InfoPop({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  return (
    <>
      <button
        type="button"
        popoverTarget={id}
        aria-label={`Data X-ray: ${label}`}
        className="inline-grid size-7 place-items-center rounded-full border-2 border-border bg-surface text-text hover:bg-surface-2"
      >
        <Info aria-hidden className="size-3.5" />
      </button>
      <div
        id={id}
        popover="auto"
        className="m-auto w-[min(92vw,28rem)] rounded-lg border-2 border-border bg-surface p-4 text-sm text-text shadow-sticker-pink-sm"
      >
        <p className="font-extrabold">{label}</p>
        <div className="mt-2 space-y-1 text-muted">{children}</div>
      </div>
    </>
  );
}

export function Banner({ children, tone = "warn" }: { children: ReactNode; tone?: "warn" | "calm" }) {
  return (
    <div
      role="status"
      className={cn(
        "flex min-h-14 items-center justify-center border-b-2 border-border px-4 py-2 text-center text-sm font-bold sm:min-h-10",
        tone === "warn" ? "bg-sticker-yellow text-ink" : "bg-surface-2 text-text",
      )}
    >
      {children}
    </div>
  );
}

/**
 * Mode strip under the header (mode comes from /api/health). Its 40 px are reserved while the request is pending and
 * kept in every mode (live shows a calm strip), so the page never shifts when the answer arrives.
 */
export function ModeBanner() {
  const health = useQuery({ queryKey: ["health"], queryFn: fetchHealth });
  if (health.isPending) return <div aria-hidden className="h-14 border-b-2 border-transparent sm:h-10" />;
  const mode = health.data?.mode;
  if (mode === "fixtures") return <Banner>synthetic demo data · every number here is invented</Banner>;
  if (mode === "replay") {
    // The freeze time, not the page time: a stored record does not get newer when the page is rebuilt.
    const frozen = health.data?.frozen_at ?? null;
    return (
      <Banner>
        replay mode · live feed paused · stored forecasts{frozen !== null ? ` up to ${formatTime(frozen)}` : ""}
      </Banner>
    );
  }
  return (
    <Banner tone="calm">live · forecasts are Rug Actuary estimates, committed on Solana before the outcome</Banner>
  );
}

export type RiskLevel = { word: string; text: string; bar: string };

/**
 * Risk word for a death probability over the horizon shown next to it (24 h, 72 h or 7 d): low < 10%, elevated 10-30%,
 * high >= 30%. Always rendered beside the number and the horizon, never color alone. Documented in the design system
 * notes; these are display bands, not model outputs, and say nothing about intent (soft death is not a scam label).
 */
export { RISK_BANDS };

/** Bands and words from core (shared with the OG card renderer); classes are the UI's own. */
export function riskOf(p: number): RiskLevel {
  const band = riskBand(p);
  if (band === "low") return { word: riskWord(p), text: "text-risk-low-on-ink", bar: "bg-risk-low-on-ink" };
  if (band === "elevated") return { word: riskWord(p), text: "text-risk-mid-on-ink", bar: "bg-risk-mid-on-ink" };
  return { word: riskWord(p), text: "text-risk-high-on-ink", bar: "bg-risk-high-on-ink" };
}

export function formatTime(unix: number): string {
  return `${new Date(unix * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}
