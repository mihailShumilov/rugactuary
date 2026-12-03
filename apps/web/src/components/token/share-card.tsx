import { formatPctInt, shortAddress } from "@rug-actuary/core";
import type { OkReport } from "@/lib/token-api";

/** Decorative preview of the odds card that "share my odds card on X" posts (the OG image arrives later). */
export function ShareCardPreview({ report }: { report: OkReport }) {
  const head = report.heads.find((x) => x.h === report.primary_h);
  if (!head) return null;
  return (
    <div
      aria-hidden
      className="foil-border w-full shrink-0 rotate-1 rounded-md border-[3px] border-transparent p-4 text-on-ink shadow-sticker-cyan-sm sm:w-48 sm:rotate-3"
    >
      <p className="font-mono text-xs text-on-ink/80">{shortAddress(report.mint)}</p>
      <p className="holo-text text-[56px] font-extrabold leading-none tracking-[-0.05em]">
        {formatPctInt(head.p_death)}
      </p>
      <p className="text-xs font-bold">dead at hour {head.h}</p>
      <p className="mt-1 font-mono text-xs text-on-ink/80">Rug Actuary estimate</p>
    </div>
  );
}
