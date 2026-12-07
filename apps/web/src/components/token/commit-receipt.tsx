import type { OkReport } from "@/lib/token-api";
import { Card, CardTitle, CopyButton, formatTime } from "./ui";

/** "receipts on Solana": the commit batch that holds this forecast and how to check it yourself. */
export function CommitReceipt({ report }: { report: OkReport }) {
  const r = report.receipt;
  const rows: { k: string; v: React.ReactNode }[] = [
    {
      k: "batch",
      v: (
        <code key="b" className="break-all font-mono text-xs">
          {r.batch_id}
        </code>
      ),
    },
    {
      k: "transaction",
      v: r.explorer_url ? (
        <a className="underline underline-offset-2" href={r.explorer_url} target="_blank" rel="noreferrer">
          view on Solscan{r.block_time ? `, ${formatTime(r.block_time)}` : ""}
        </a>
      ) : (
        <span>no on-chain transaction recorded for this entry{report.mode === "fixtures" ? " (demo data)" : ""}</span>
      ),
    },
    {
      k: "merkle root",
      v: r.merkle_root ? (
        <code key="m" className="break-all font-mono text-xs">
          {r.merkle_root}
        </code>
      ) : (
        "not available"
      ),
    },
    {
      k: "public file",
      v: r.public_url ? (
        <a className="break-all underline underline-offset-2" href={r.public_url}>
          batch file (JSONL)
        </a>
      ) : (
        "not available"
      ),
    },
    {
      k: "merkle proof",
      v:
        report.mode === "fixtures" ? (
          "not served in demo data"
        ) : (
          <a className="underline underline-offset-2" href={r.proof_url}>
            proof for the {report.primary_h} h forecast
          </a>
        ),
    },
    {
      k: "model",
      v: (
        <code key="h" className="break-all font-mono text-xs">
          {report.model.hash}
        </code>
      ),
    },
  ];
  return (
    <Card aria-labelledby="receipt-title">
      <CardTitle id="receipt-title">receipts on Solana</CardTitle>
      <p className="mt-1 text-sm text-muted">
        {report.mode === "fixtures"
          ? "In live mode a forecast is written into a public batch and its root committed in a Solana memo, so it can't be edited after the fact. This entry is synthetic: it was never committed."
          : "This forecast was written into a public batch and its root committed in a Solana memo, so it can't be edited after the fact."}
      </p>
      <dl className="mt-4 grid gap-x-4 gap-y-3 text-sm sm:grid-cols-[8rem_1fr]">
        {rows.map(({ k, v }) => (
          <div key={k} className="contents">
            <dt className="text-muted">{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {report.mode === "fixtures" ? (
        <p className="mt-4 rounded-md border-2 border-dashed border-border p-3 text-sm">
          <span className="font-bold">synthetic demo data.</span> Nothing here was committed on Solana, so there is no
          verify command for it. In live mode this card shows one you can run against the public batch file.
        </p>
      ) : (
        <div className="mt-4">
          <p className="text-sm font-bold">check it yourself</p>
          <div className="mt-2 flex items-start gap-2">
            <code className="block grow break-all rounded-md border-2 border-border bg-surface-2 p-3 font-mono text-xs">
              {r.verify_command}
            </code>
            <CopyButton text={r.verify_command} label="Copy verify command" />
          </div>
        </div>
      )}
    </Card>
  );
}
