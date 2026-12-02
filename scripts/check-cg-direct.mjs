// Golden rule 1: only packages/coingecko may talk to pro-api.coingecko.com.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const allowed = [
  "packages/coingecko/",
  "docs/",
  "scripts/check-cg-direct.mjs",
  ".claude/",
  "CLAUDE.md",
  ".env.example",
  ".mcp.json",
];
const skip = new Set([
  "node_modules",
  ".git",
  "dist",
  ".wrangler",
  ".turbo",
  ".venv",
  "coverage",
  ".probe",
  ".playwright-mcp",
]);
const hits = [];

function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (skip.has(name)) continue;
    const p = join(dir, name);
    const rel = relative(root, p);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(ts|tsx|js|mjs|py|jsonc?)$/.test(name) && !allowed.some((a) => rel.startsWith(a))) {
      if (readFileSync(p, "utf8").includes("pro-api.coingecko.com")) hits.push(rel);
    }
  }
}
walk(root);
if (hits.length > 0) {
  console.error(`Direct CoinGecko access outside packages/coingecko:\n${hits.join("\n")}`);
  process.exit(1);
}
console.log("ok: no direct CoinGecko access outside packages/coingecko");
