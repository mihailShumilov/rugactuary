/**
 * Writes the synthetic offline pack for `pnpm demo` (MODE=fixtures): fixtures/web/pack.json.
 * Deterministic; no network, no keys. Run: pnpm fixtures:web
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { buildWebFixtures } from "../../apps/web/worker/data/fixture-gen";

const pack = await buildWebFixtures();
const dir = new URL("../web/", import.meta.url);
mkdirSync(dir, { recursive: true });
const out = new URL("pack.json", dir);
writeFileSync(out, `${JSON.stringify(pack, null, 2)}\n`);
console.log(`wrote ${out.pathname}: ${pack.batches.length} batches, ${Object.keys(pack.files).length} public files`);
