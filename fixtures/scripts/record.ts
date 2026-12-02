/**
 * Records a small fixture pack through packages/coingecko (BUILD_SPEC §17.1 step 10).
 * Phase 0: plans the requests and validates the sanitizer; live recording lands with the client in M1.
 */
import { readFileSync } from "node:fs";
import { cacheKey } from "@rug-actuary/coingecko";

type Target = { endpoint: string; path: string; params: Record<string, string | number | boolean> };

const SECRET_PATTERNS = [/x-cg-pro-api-key/i, /api-key=/i, /CG-[A-Za-z0-9]{20,}/];

export function assertNoSecrets(text: string): void {
  for (const p of SECRET_PATTERNS) if (p.test(text)) throw new Error(`Fixture contains a secret-like value (${p})`);
}

const dryRun = process.argv.includes("--dry-run");
const { requests } = JSON.parse(readFileSync(new URL("./targets.json", import.meta.url), "utf8")) as {
  requests: Target[];
};

for (const r of requests) {
  const key = await cacheKey("GET", r.path, r.params);
  console.log(`${r.endpoint}\t${r.path}\t${key.slice(0, 12)}`);
}
console.log(`${requests.length} request(s), ~${requests.length} credit(s).`);
if (!dryRun) {
  console.error("Live recording is not wired yet (needs the packages/coingecko request pipeline, M1). Use --dry-run.");
  process.exitCode = 1;
}
