import type { OkReport } from "@/lib/token-api";
import { Card, CardTitle } from "./ui";

/** "red flags": where this token sits closest to past dead tokens. Comparison, not causation. */
export function DriverList({ drivers }: { drivers: OkReport["drivers"] }) {
  return (
    <Card aria-labelledby="drivers-title">
      <CardTitle id="drivers-title">red flags</CardTitle>
      <p className="mt-1 text-sm text-muted">{drivers.caveat}</p>
      {drivers.kind === "features" ? (
        <ul className="mt-4 space-y-3">
          {drivers.items.map((d) => (
            <li key={d.feature} className="rounded-md border-2 border-border bg-surface-2 p-3 text-sm">
              <span className="font-bold">{d.label}</span>
              <span className="block text-muted">{d.text.slice(d.label.length + 2)}</span>
              <span className="mt-1 block font-mono text-xs text-muted">
                {Math.round(d.pct_in_dead * 100)}% of dead tokens are at or below this value,{" "}
                {Math.round(d.pct_in_survivors * 100)}% of survivors
              </span>
            </li>
          ))}
        </ul>
      ) : drivers.kind === "cell" ? (
        <div className="mt-4 rounded-md border-2 border-dashed border-border p-4 text-sm">
          <p>
            Base-rate cell used: <span className="font-mono">{drivers.cell}</span>
          </p>
          <p className="mt-2 text-muted">{drivers.note}</p>
        </div>
      ) : (
        <p className="mt-4 rounded-md border-2 border-dashed border-border p-4 text-sm">{drivers.note}</p>
      )}
    </Card>
  );
}
