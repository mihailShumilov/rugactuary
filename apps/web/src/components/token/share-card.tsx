import { formatPctInt, shortAddress } from "@rug-actuary/core";
import type { OkReport } from "@/lib/token-api";

/** Decorative preview of the odds card that "share my odds card on X" posts (the OG image arrives later). */
export function ShareCardPreview({ report }: { report: OkReport }) {
  const head = report.heads.find((x) => x.h === report.primary_h);
  if (!head) return null;
  return (
    <div
      aria-hidden
      className="w-40 shrink-0 rotate-3 rounded-md border-2 border-sticker-ink bg-ink p-3 text-on-ink shadow-sticker-cyan-sm"
    >
      <p className="font-mono text-xs text-on-ink/80">{shortAddress(report.mint)}</p>
      <p className="holo-text text-[44px] font-extrabold leading-none tracking-[-0.05em]">
        {formatPctInt(head.p_death)}
      </p>
      <p className="text-xs font-bold">dead at hour {head.h}</p>
      <p className="mt-1 font-mono text-xs text-on-ink/80">Rug Actuary estimate</p>
    </div>
  );
}
