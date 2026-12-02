import { createReadRpc } from "@rug-actuary/solana";
import { Command, InvalidArgumentError } from "commander";
import {
  formatReport,
  loadProtocolMemo,
  type Report,
  sanitize,
  type TxOptions,
  type VerifierDeps,
  verifyAll,
  verifyBatch,
  verifyInclusion,
  verifyOutcomes,
} from "./verify";

export type GlobalOpts = {
  json?: boolean;
  rpc: string;
  baseUrl?: string;
  committer?: string;
  protocolSig?: string;
};
export type Io = {
  out: (line: string) => void;
  makeDeps?: (opts: GlobalOpts) => VerifierDeps;
};

export const DEFAULT_RPC = "https://api.mainnet-beta.solana.com";
/** Largest public file the verifier will download. */
export const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;

export class DownloadTooLarge extends Error {
  override name = "DownloadTooLarge";
}

/** GET with a hard size cap: Content-Length is checked first, then the streamed byte count. */
export async function fetchBytes(url: string, fetchFn: typeof fetch = fetch): Promise<Uint8Array | null> {
  const res = await fetchFn(url, { signal: AbortSignal.timeout(60_000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET ${url} failed with HTTP ${res.status}`);
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > MAX_DOWNLOAD_BYTES) throw new DownloadTooLarge(`${url}: ${declared} bytes > ${MAX_DOWNLOAD_BYTES}`);
  if (!res.body) return new Uint8Array(0);
  const parts: Uint8Array[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_DOWNLOAD_BYTES) {
      await reader.cancel();
      throw new DownloadTooLarge(`${url}: more than ${MAX_DOWNLOAD_BYTES} bytes`);
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out;
}

export function defaultDeps(opts: GlobalOpts): VerifierDeps {
  return { rpc: createReadRpc(opts.rpc), fetchBytes: (u) => fetchBytes(u), baseUrl: opts.baseUrl ?? null };
}

const parseHead = (v: string): number => {
  if (!["24", "72", "168"].includes(v)) throw new InvalidArgumentError("h must be 24, 72 or 168");
  return Number(v);
};
const parseDate = (v: string): number => {
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new InvalidArgumentError("expected a date such as 2026-12-03");
  return Math.floor(t / 1000);
};

type Outcome = { reports: Report[]; extra?: Record<string, unknown>; summary?: string[] };

/** Public verifier CLI (BUILD_SPEC §9.4). Depends only on core + solana. Exit 0 = verified, 1 = failed, 2 = error. */
export function buildProgram(io: Io = { out: (l) => console.log(l) }): Command {
  const program = new Command()
    .name("rug-actuary-verify")
    .description("Verify Rug Actuary forecast batches committed on Solana mainnet")
    .option("--json", "machine-readable output")
    .option("--rpc <url>", "Solana RPC URL (read-only)", DEFAULT_RPC)
    .option("--base-url <url>", "Rug Actuary PUBLIC_BASE_URL (serves /public/batches/<id>.jsonl)")
    .option("--committer <address>", "expected committer address (fee payer of every memo)")
    .option("--protocol-sig <signature>", "signature of the RA1|protocol memo; checks each commit's p= against it");

  const opts = () => program.opts<GlobalOpts>();
  const emit = ({ reports, extra, summary }: Outcome) => {
    const ok = reports.every((r) => r.ok);
    if (opts().json) {
      io.out(JSON.stringify(reports.length === 1 && !extra ? reports[0] : { ok, reports, ...extra }));
    } else {
      for (const r of reports) for (const l of formatReport(r)) io.out(l);
      for (const l of summary ?? []) io.out(sanitize(l));
    }
    process.exitCode = ok ? 0 : 1;
  };
  const run = (command: string, f: (deps: VerifierDeps) => Promise<Outcome>) => async () => {
    try {
      emit(await f((io.makeDeps ?? defaultDeps)(opts())));
    } catch (e) {
      const error = sanitize(e instanceof Error ? `${e.name}: ${e.message}` : "unknown error");
      io.out(opts().json ? JSON.stringify({ ok: false, command, error }) : `ERROR ${command}: ${error}`);
      process.exitCode = 2;
    }
  };
  /** Committer + on-chain protocol hash (from --protocol-sig) shared by every command. */
  const txOpts = async (d: VerifierDeps, sig?: string): Promise<TxOptions> => {
    const { committer, protocolSig } = opts();
    const protocol = protocolSig ? await loadProtocolMemo(d, protocolSig, committer) : null;
    return {
      ...(committer ? { committer } : {}),
      ...(protocol ? { protocol12s: [protocol.slice(0, 12)] } : {}),
      ...(sig ? { sig } : {}),
    };
  };

  program
    .command("batch <batchId>")
    .description("recompute the Merkle root, check the commit memo and t0 <= block_time <= t0 + 3600")
    .option("--sig <signature>", "commit transaction signature (default: from the public manifest)")
    .action((batchId: string, o: { sig?: string }) =>
      run("batch", async (d) => ({ reports: [await verifyBatch(d, batchId, await txOpts(d, o.sig))] }))(),
    );
  program
    .command("proof <batchId> <pool> <h>")
    .description("check one record's inclusion proof against the on-chain root")
    .option("--sig <signature>", "commit transaction signature")
    .action((batchId: string, pool: string, h: string, o: { sig?: string }) =>
      run("proof", async (d) => ({
        reports: [await verifyInclusion(d, batchId, pool, parseHead(h), await txOpts(d, o.sig))],
      }))(),
    );
  program
    .command("outcomes <resolveBatchId>")
    .description("recompute the outcomes root, the batch Brier score and the for= hash")
    .option("--sig <signature>", "resolve transaction signature")
    .option("--deep", "also verify every referenced commit batch on-chain")
    .action((id: string, o: { sig?: string; deep?: boolean }) =>
      run("outcomes", async (d) => ({
        reports: [await verifyOutcomes(d, id, { ...(await txOpts(d, o.sig)), ...(o.deep ? { deep: true } : {}) })],
      }))(),
    );
  program
    .command("all")
    .description("verify every commit and resolve memo paid by --committer since a date")
    .requiredOption("--since <date>", "e.g. 2026-12-03", parseDate)
    .action((o: { since: number }) =>
      run("all", async (d) => {
        const base = await txOpts(d);
        if (!base.committer) throw new InvalidArgumentError("--committer is required for `all`");
        const r = await verifyAll(d, {
          committer: base.committer,
          since: o.since,
          ...(base.protocol12s ? { protocol12s: base.protocol12s } : {}),
        });
        return {
          reports: r.reports,
          extra: { foreign: r.foreign, unreadable: r.unreadable, protocols: r.protocols },
          summary: [
            `protocol memos: ${r.protocols.join(", ") || "none found"}`,
            `ignored ${r.foreign} memo tx(s) not paid by the committer`,
            ...(r.unreadable.length ? [`could not read ${r.unreadable.length} tx(s): ${r.unreadable.join(", ")}`] : []),
          ],
        };
      })(),
    );
  return program;
}
