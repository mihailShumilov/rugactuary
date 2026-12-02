/**
 * Build M0 = frozen baseline A (protocol P1 §5 "Cold start") as model.json + model-card.md. Offline: no API calls.
 *
 *   pnpm probe:run tools/probe/scripts/m0-export.ts [--labels24 <path>] [--rates72 <path>] [--out <dir>]
 *
 * Inputs (defaults under docs/decisions/data/):
 * - m0-pilot-labels-24h.json  — `m0-pilot.ts label 24` output: labels[] {pool, dex, offset_h, status, reason,
 *   end_price_ratio}; m0-pilot-cohort.json supplies quotes and the waves (last wave used is listed in the card);
 * - m0-72h-labels.json        — `m0-72h.ts` output: rows[] {pool, dex, quote, offset_h, status, end_price_ratio}.
 * Output (default docs/decisions/data/m0/): model.json (kind rates, F1/L1, hash = sha256(JCS without model_hash))
 * and model-card.md. Upload model.json to R2 PUBLIC `public/models/<model_hash>.json` and set MODEL_HASH.
 *
 * Rates: cells `${h}|${dex}|${offset_h}`, `${h}|${dex}`, `${h}` with {p = deaths / n, n}; unresolvable and
 * excluded rows are not counted. Inference skips cells with n < 30 (protocol §6). The 168 h head is a copy of the
 * 72 h rates (placeholder, protocol §5: not an estimate of the 7-day rate). If a head-level cell has n < 30 the
 * model sets `allow_small_head_cells: true` and the card says so.
 * LGD / survivor loss: mean loss_frac = clip(1 − end_price_ratio, 0, 1) of dead / alive 24 h pilot rows with a
 * finite ratio, by cohort `${dex}|${quote}` when the cohort has ≥ 30 such rows; defaults = pooled means
 * (fallbacks 0.9 / 0.1 when no row has a finite ratio).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { computeModelHash, loadModel } from "../../../packages/core/src/model";

const DATA = join(new URL("../../..", import.meta.url).pathname, "docs", "decisions", "data");
const args = process.argv.slice(2);
const arg = (name: string, dflt: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? (args[i + 1] ?? dflt) : dflt;
};
const LABELS24 = arg("--labels24", join(DATA, "m0-pilot-labels-24h.json"));
const RATES72 = arg("--rates72", join(DATA, "m0-72h-labels.json"));
const COHORT = join(DATA, "m0-pilot-cohort.json");
const OUT = arg("--out", join(DATA, "m0"));
const MIN_N = 30;

type Json = Record<string, unknown>;
type Row = { pool: string; dex: string; quote: string; offset_h: number; status: string; ratio: number };
const read = (p: string): Json => {
  if (!existsSync(p)) throw new Error(`missing input ${p}`);
  return JSON.parse(readFileSync(p, "utf8")) as Json;
};

const cohort = read(COHORT) as { waves: string[]; rows: Array<{ pool: string; offset_h: number; quote: string }> };
const quoteOf = new Map(cohort.rows.map((r) => [`${r.pool}:${r.offset_h}`, r.quote]));
const l24 = read(LABELS24) as { labels: Json[]; labelled_at?: string };
const r72 = read(RATES72) as { rows: Json[]; estimated_at?: string; credits?: number };

const toRow = (x: Json, quote: string | undefined): Row => ({
  pool: String(x.pool),
  dex: String(x.dex),
  quote: quote ?? String(x.quote ?? "?"),
  offset_h: Number(x.offset_h),
  status: String(x.status),
  ratio: Number(x.end_price_ratio),
});
const rows24 = l24.labels.map((x) => toRow(x, quoteOf.get(`${x.pool}:${x.offset_h}`)));
const rows72 = r72.rows.map((x) => toRow(x, undefined));
const resolved = (rs: Row[]) => rs.filter((r) => r.status === "dead" || r.status === "alive");

type Cell = { p: number; n: number };
type CardCell = { n: number; pools: number; deaths: number };
function cells(h: number, rs: Row[]): { rates: Record<string, Cell>; card: Record<string, CardCell> } {
  const acc: Record<string, { n: number; deaths: number; pools: Set<string> }> = {};
  for (const r of resolved(rs)) {
    for (const key of [`${h}|${r.dex}|${r.offset_h}`, `${h}|${r.dex}`, `${h}`]) {
      const c = acc[key] ?? { n: 0, deaths: 0, pools: new Set<string>() };
      c.n++;
      if (r.status === "dead") c.deaths++;
      c.pools.add(r.pool);
      acc[key] = c;
    }
  }
  const rates: Record<string, Cell> = {};
  const card: Record<string, CardCell> = {};
  for (const [k, c] of Object.entries(acc)) {
    rates[k] = { p: Math.round((c.deaths / c.n) * 1e6) / 1e6, n: c.n };
    card[k] = { n: c.n, pools: c.pools.size, deaths: c.deaths };
  }
  return { rates, card };
}

const a24 = cells(24, rows24);
const a72 = cells(72, rows72);
const rates168: Record<string, Cell> = {};
for (const [k, v] of Object.entries(a72.rates)) rates168[k.replace(/^72/, "168")] = v;
const rates = { ...a24.rates, ...a72.rates, ...rates168 };
const smallHeads = ["24", "72", "168"].filter((h) => (rates[h]?.n ?? 0) < MIN_N);
if (["24", "72", "168"].some((h) => rates[h] === undefined)) throw new Error("a head has no resolved rows");

const loss = (r: Row) => Math.min(1, Math.max(0, 1 - r.ratio));
function lossTable(status: "dead" | "alive", fallback: number) {
  const rs = resolved(rows24).filter((r) => r.status === status && Number.isFinite(r.ratio));
  const mean = (xs: Row[]) => Math.round((xs.reduce((s, r) => s + loss(r), 0) / xs.length) * 1e6) / 1e6;
  const by: Record<string, number> = {};
  for (const key of new Set(rs.map((r) => `${r.dex}|${r.quote}`))) {
    const xs = rs.filter((r) => `${r.dex}|${r.quote}` === key);
    if (xs.length >= MIN_N) by[key] = mean(xs);
  }
  return { by_cohort: by, default: rs.length ? mean(rs) : fallback, n: rs.length };
}
const lgd = lossTable("dead", 0.9);
const ls = lossTable("alive", 0.1);

const lastWave = cohort.waves.at(-1) ?? null;
const body: Json = {
  format: "rug-actuary-model/v1",
  model_id: "M0",
  kind: "rates",
  feature_version: "F1",
  label_version: "L1",
  features: [],
  rates,
  lgd: { by_cohort: lgd.by_cohort, default: lgd.default },
  survivor_loss: { by_cohort: ls.by_cohort, default: ls.default },
  ...(smallHeads.length ? { allow_small_head_cells: true } : {}),
  placeholders: { "168": "copy of the 72 h head rates (protocol P1 §5); not an estimate of the 7-day rate" },
  sources: {
    h24: { pilot_last_wave: lastWave, labelled_at: l24.labelled_at ?? null },
    h72: { estimated_at: r72.estimated_at ?? null, credits: r72.credits ?? null },
  },
};
const model = { ...body, model_hash: await computeModelHash(body) };
await loadModel(model); // same validation the engine runs
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "model.json"), `${JSON.stringify(model, null, 1)}\n`);

const table = (card: Record<string, CardCell>) =>
  Object.entries(card)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, c]) => `| \`${k.replaceAll("|", "\\|")}\` | ${c.n} | ${c.pools} | ${c.deaths} | ${c.n >= MIN_N ? "used" : "falls back"} |`)
    .join("\n");
const card = `# Model card — M0 (frozen baseline A)

- model_hash: \`${model.model_hash}\`
- kind: rates (base rate per head × DEX × offset bucket; protocol P1 §5–§6), feature version F1, label version L1
- 24 h head: M0 pilot, last wave used: ${lastWave ?? "n/a"}; labelled at ${l24.labelled_at ?? "n/a"}
- 72 h head: megafilter estimation at ${r72.estimated_at ?? "n/a"} (labels by conditions 1 and 3 only; no reserve filter)
- 168 h head: **placeholder** — copy of the 72 h rates; not an estimate of the 7-day rate and expected to be too low
- Cells with n < ${MIN_N} fall back (head × DEX, then head).${
  smallHeads.length
    ? `\n- **allow_small_head_cells = true**: head cell(s) ${smallHeads.join(", ")} have n < ${MIN_N}.`
    : ""
}
- LGD default ${lgd.default} (from ${lgd.n} dead pilot rows), survivor loss default ${ls.default} (from ${ls.n} alive rows)

## 24 h cells

| cell | rows | pools | deaths | inference |
|---|---|---|---|---|
${table(a24.card)}

## 72 h cells (168 h uses the same)

| cell | rows | pools | deaths | inference |
|---|---|---|---|---|
${table(a72.card)}
`;
writeFileSync(join(OUT, "model-card.md"), card);
console.log(JSON.stringify({ model_hash: model.model_hash, out: OUT, small_head_cells: smallHeads }));
