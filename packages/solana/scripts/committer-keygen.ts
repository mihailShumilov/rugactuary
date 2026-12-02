/**
 * pnpm committer:keygen [--out <file>] [--upload]
 * pnpm committer:keygen --from <file> --upload
 *
 * Creates the dedicated hot committer wallet (BUILD_SPEC §9.3, §13):
 *  - writes the keypair as a Solana CLI JSON array (64 numbers) to --out with mode 0600, OUTSIDE the repo
 *    (default ~/.config/rug-actuary/committer.json). Refuses to overwrite: a funded key is never replaced.
 *  - prints ONLY the public address, to fund with ≤ 0.05 SOL.
 *  - with --upload: pipes the base58 secret over stdin into `wrangler secret put COMMITTER_SECRET_KEY`
 *    for the engine Worker. The secret is never printed and never passed as a command-line argument.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { generateExportableKeypair, secretKeyToBase58 } from "../src/keypair";

const SECRET_NAME = "COMMITTER_SECRET_KEY";
const repoRoot = resolve(new URL("../../..", import.meta.url).pathname);
const args = process.argv.slice(2);
const value = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

async function main(): Promise<void> {
  const from = value("--from");
  const out = resolve(value("--out") ?? join(homedir(), ".config", "rug-actuary", "committer.json"));
  let secretKey: Uint8Array;
  let address: string;

  if (from) {
    secretKey = new Uint8Array(JSON.parse(readFileSync(resolve(from), "utf8")) as number[]);
    address = (await createKeyPairSignerFromBytes(secretKey)).address;
    console.log(`Loaded committer keypair from ${resolve(from)}`);
  } else {
    if (out.startsWith(`${repoRoot}/`)) throw new Error(`Refusing to write the keypair inside the repo (${out}).`);
    if (existsSync(out)) throw new Error(`${out} already exists. Refusing to overwrite a possibly funded key.`);
    ({ secretKey, address } = await generateExportableKeypair());
    mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
    writeFileSync(out, `${JSON.stringify(Array.from(secretKey))}\n`, { mode: 0o600, flag: "wx" });
    console.log(`Wrote committer keypair to ${out} (mode 600). Back it up; never commit it.`);
  }

  console.log(`Committer address: ${address}`);
  console.log(`Fund it with ≤ 0.05 SOL. Explorer: https://solscan.io/account/${address}`);

  if (args.includes("--upload")) {
    const res = spawnSync("pnpm", ["exec", "wrangler", "secret", "put", SECRET_NAME], {
      cwd: join(repoRoot, "apps", "engine"),
      input: secretKeyToBase58(secretKey),
      stdio: ["pipe", "inherit", "inherit"],
    });
    if (res.status !== 0) throw new Error("wrangler secret put failed (see output above).");
  } else {
    console.log(
      `Not uploaded. To set ${SECRET_NAME} on the engine Worker: pnpm committer:keygen --from ${out} --upload`,
    );
  }
  secretKey.fill(0);
}

main().catch((err: Error) => {
  console.error(err.message);
  process.exitCode = 1;
});
