import type { OkReport } from "@/lib/token-api";
import { Card, formatTime, Takeaway } from "./ui";

/** Every F1 value the model saw, with the time it is as of (at or before t0) and where it came from. */
export function DataXray({ report, open }: { report: OkReport; open: boolean }) {
  const sources = new Map(report.sources.map((s) => [s.id, s]));
  return (
    <Card aria-labelledby="xray-title">
      <details open={open} key={String(open)}>
        <summary className="cursor-pointer text-lg font-extrabold tracking-tight">
          <span id="xray-title">data x-ray</span>
        </summary>
        <Takeaway>
          The inputs behind the number. Every value uses data from {formatTime(report.t0)} or earlier; nothing after the
          forecast.
        </Takeaway>
        <h3 className="mt-4 text-sm font-bold">sources</h3>
        <ul className="mt-2 space-y-2 text-xs">
          {report.sources.map((s) => (
            <li key={s.id} className="rounded-md border-2 border-border bg-surface-2 p-2">
              <span className="font-bold">{s.provider}</span> <span className="font-mono break-all">{s.endpoint}</span>
              <span className="block font-mono text-muted break-all">
                {Object.entries(s.params)
                  .map(([k, v]) => `${k}=${v}`)
                  .join(" ")}
                {s.fetched_at !== null
                  ? ` · fetched ${formatTime(s.fetched_at)}`
                  : " · stored incrementally, read up to t0"}
                {` · ${s.cache}`}
                {s.raw_key ? ` · raw ${s.raw_key}` : ""}
              </span>
            </li>
          ))}
        </ul>
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[32rem] text-left text-sm">
            <caption className="sr-only">F1 feature values used for this forecast</caption>
            <thead>
              <tr className="border-b-2 border-border text-xs text-muted">
                <th scope="col" className="py-2 pr-3 font-bold">
                  feature
                </th>
                <th scope="col" className="py-2 pr-3 font-bold">
                  value
                </th>
                <th scope="col" className="py-2 pr-3 font-bold">
                  as of
                </th>
                <th scope="col" className="py-2 font-bold">
                  source
                </th>
              </tr>
            </thead>
            <tbody>
              {report.features.map((f) => {
                const src = sources.get(f.source);
                return (
                  <tr key={f.name} className="border-b border-border/30">
                    <th scope="row" className="py-2 pr-3 font-normal">
                      {f.label}
                      <span className="block font-mono text-xs text-muted">{f.name}</span>
                    </th>
                    <td className="py-2 pr-3 font-mono">{f.display}</td>
                    <td className="py-2 pr-3 font-mono text-xs">{formatTime(f.as_of)}</td>
                    <td className="py-2 text-xs">
                      {src ? `${src.provider} · ${src.endpoint.split("/").at(-1)}` : f.source}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </details>
    </Card>
  );
}
