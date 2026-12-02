import { createReadRpc } from "@rug-actuary/solana";
import { Command, InvalidArgumentError } from "commander";
import {
  formatReport,
  type Report,
  type VerifierDeps,
  verifyAll,
  verifyBatch,
  verifyInclusion,
  verifyOutcomes,
} from "./verify";

export type GlobalOpts = { json?: boolean; rpc: string; baseUrl?: string; committer?: string };
export type Io = {
  out: (line: string) => void;
  makeDeps?: (opts: GlobalOpts) => VerifierDeps;
};

export const DEFAULT_RPC = "https://api.mainnet-beta.solana.com";

async function fetchBytes(url: string): Promise<Uint8Array | null> {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET ${url} failed with HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

export function defaultDeps(opts: GlobalOpts): VerifierDeps {
  return { rpc: createReadRpc(opts.rpc), fetchBytes, baseUrl: opts.baseUrl ?? null };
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

/** Public verifier CLI (BUILD_SPEC §9.4). Depends only on core + solana. Exit 0 = verified, 1 = failed, 2 = error. */
export function buildProgram(io: Io = { out: (l) => console.log(l) }): Command {
  const program = new Command()
    .name("rug-actuary-verify")
    .description("Verify Rug Actuary forecast batches committed on Solana mainnet")
    .option("--json", "machine-readable output")
    .option("--rpc <url>", "Solana RPC URL (read-only)", DEFAULT_RPC)
    .option("--base-url <url>", "Rug Actuary PUBLIC_BASE_URL (serves /public/batches/<id>.jsonl)")
    .option("--committer <address>", "expected committer address (fee payer of every memo)");

  const opts = () => program.opts<GlobalOpts>();
  const emit = (reports: Report[]) => {
    if (opts().json)
      io.out(JSON.stringify(reports.length === 1 ? reports[0] : { ok: reports.every((r) => r.ok), reports }));
    else for (const r of reports) for (const l of formatReport(r)) io.out(l);
    process.exitCode = reports.every((r) => r.ok) ? 0 : 1;
  };
  const run = (command: string, f: (deps: VerifierDeps) => Promise<Report[]>) => async () => {
    try {
      emit(await f((io.makeDeps ?? defaultDeps)(opts())));
    } catch (e) {
      const error = e instanceof Error ? `${e.name}: ${e.message}` : "unknown error";
      io.out(opts().json ? JSON.stringify({ ok: false, command, error }) : `ERROR ${command}: ${error}`);
      process.exitCode = 2;
    }
  };
  const committer = () => (opts().committer ? { committer: opts().committer as string } : {});

  program
    .command("batch <batchId>")
    .description("recompute the Merkle root, check the commit memo and t0 <= block_time <= t0 + 3600")
    .option("--sig <signature>", "commit transaction signature (default: from the public manifest)")
    .action((batchId: string, o: { sig?: string }) =>
      run("batch", async (d) => [
        await verifyBatch(d, batchId, { ...committer(), ...(o.sig ? { sig: o.sig } : {}) }),
      ])(),
    );
  program
    .command("proof <batchId> <pool> <h>")
    .description("check one record's inclusion proof against the on-chain root")
    .option("--sig <signature>", "commit transaction signature")
    .action((batchId: string, pool: string, h: string, o: { sig?: string }) =>
      run("proof", async (d) => [
        await verifyInclusion(d, batchId, pool, parseHead(h), { ...committer(), ...(o.sig ? { sig: o.sig } : {}) }),
      ])(),
    );
  program
    .command("outcomes <resolveBatchId>")
    .description("recompute the outcomes root, the batch Brier score and the for= hash")
    .option("--sig <signature>", "resolve transaction signature")
    .option("--deep", "also verify every referenced commit batch on-chain")
    .action((id: string, o: { sig?: string; deep?: boolean }) =>
      run("outcomes", async (d) => [
        await verifyOutcomes(d, id, {
          ...committer(),
          ...(o.sig ? { sig: o.sig } : {}),
          ...(o.deep ? { deep: true } : {}),
        }),
      ])(),
    );
  program
    .command("all")
    .description("verify every commit and resolve memo of --committer since a date")
    .requiredOption("--since <date>", "e.g. 2026-12-03", parseDate)
    .action((o: { since: number }) =>
      run("all", async (d) => {
        const c = opts().committer;
        if (!c) throw new InvalidArgumentError("--committer is required for `all`");
        return verifyAll(d, { committer: c, since: o.since });
      })(),
    );
  return program;
}
