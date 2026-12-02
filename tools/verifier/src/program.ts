import { Command } from "commander";

export type Io = { out: (line: string) => void };

/** Public verifier CLI (BUILD_SPEC §9.4). Depends only on core + solana. Commands are stubs until M2. */
export function buildProgram(io: Io = { out: (l) => console.log(l) }): Command {
  const program = new Command()
    .name("rug-actuary-verify")
    .description("Verify Rug Actuary forecast batches committed on Solana mainnet")
    .option("--json", "machine-readable output")
    .option("--rpc <url>", "Solana RPC URL", "https://api.mainnet-beta.solana.com")
    .option("--base-url <url>", "Rug Actuary PUBLIC_BASE_URL");

  const notYet = (what: string) => () => {
    const json = program.opts<{ json?: boolean }>().json;
    io.out(
      json
        ? JSON.stringify({ ok: false, error: "not_implemented", command: what })
        : `${what}: not implemented yet (M2)`,
    );
    process.exitCode = 2;
  };

  program.command("batch <batchId>").description("recompute root, check memo and block time").action(notYet("batch"));
  program.command("proof <batchId> <pool>").description("check a pool's inclusion proof").action(notYet("proof"));
  program
    .command("outcomes <resolveBatchId>")
    .description("recompute outcomes root + Brier")
    .action(notYet("outcomes"));
  program.command("all").description("verify every batch").option("--since <date>").action(notYet("all"));
  return program;
}
