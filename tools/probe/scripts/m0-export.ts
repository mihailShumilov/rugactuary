/**
 * Build M0 = frozen baseline A (protocol P1 §5 "Cold start") as model.json + model-card.md. Offline: no API calls.
 *
 *   pnpm probe:run tools/probe/scripts/m0-export.ts [--labels24 <path>] [--rates72 <path>] [--obs24 <path>] [--out <dir>]
 *
 * Inputs (defaults under docs/decisions/data/):
 * - m0-pilot-labels-24h.json — `m0-pilot.ts label 24` output: labels[] {pool, dex, offset_h, status, reason,
 *   end_price_ratio}; m0-pilot-cohort.json supplies quotes and the waves;
 * - m0-72h-labels.json — `m0-72h.ts` output: rows[], sampling, excluded, estimated_at.
 * Output (default docs/decisions/data/m0/): model.json and model-card.md. The model card is the `card` object
 * INSIDE model.json, so model_hash = sha256(JCS(model.json without model_hash)) covers it (protocol §5);
 * model-card.md is only a rendering of it. Upload model.json to R2 PUBLIC `public/models/<model_hash>.json` and
 * set MODEL_HASH.
 *
 * Rates: cells `${h}|${dex}|${offset_h}`, `${h}|${dex}`, `${h}` with {p = deaths / n, n}; only dead / alive rows
 * count (excluded and unresolvable rows are counted in `card.excluded`). Inference skips cells with n < 30; a head
 * cell with n < 30 is used as is and flagged (`allow_small_head_cells`, `card.small_head_cells`; protocol §6).
 * The 168 h head is a copy of the 72 h rates (`card.placeholder_168h`).
 * LGD / survivor loss: mean clip(1 − end_price_ratio, 0, 1) of dead / alive 24 h pilot rows with a finite ratio,
 * by cohort `${dex}|${quote}` when it has ≥ 30 such rows; defaults = pooled means (0.9 / 0.1 when none).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { computeModelHash, loadModel } from "../../../packages/core/src/model";

const ROOT = new URL("../../..", import.meta.url).pathname;
const DATA = join(ROOT, "docs", "decisions", "data");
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
const HEADS = ["24", "72", "168"] as const;

type Json = Record<string, unknown>;
type Row = { pool: string; dex: string; quote: string; offset_h: number; status: string; reason: string; ratio: number };
const bytesOf = new Map<string, Buffer>();
const read = (p: string): Json => {
  if (!existsSync(p)) throw new Error(`missing input ${p}`);
  const b = readFileSync(p);
  bytesOf.set(p, b);
  return JSON.parse(b.toString("utf8")) as Json;
};
const repoPath = (p: string) => relative(ROOT, p);

const cohort = read(COHORT) as { waves: string[]; rows: Array<{ pool: string; offset_h: number; quote: string }> };
const quoteOf = new Map(cohort.rows.map((r) => [`${r.pool}:${r.offset_h}`, r.quote]));
const l24 = read(LABELS24) as { labels: Json[]; labelled_at?: string };
const r72 = read(RATES72) as {
  rows: Json[];
  estimated_at?: string;
  credits?: number;
  sampling?: Json;
  excluded?: Record<string, number>;
  stopped_by_cap?: boolean;
  pools_unprocessed?: number;
};

const toRow = (x: Json, quote: string | undefined): Row => ({
  pool: String(x.pool),
  dex: String(x.dex),
  quote: quote ?? String(x.quote ?? "?"),
  offset_h: Number(x.offset_h),
  status: String(x.status),
  reason: String(x.reason ?? ""),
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
  for (const k of Object.keys(acc).sort()) {
    const c = acc[k];
    if (!c) continue;
    rates[k] = { p: Math.round((c.deaths / c.n) * 1e6) / 1e6, n: c.n };
    card[k] = { n: c.n, pools: c.pools.size, deaths: c.deaths };
  }
  return { rates, card };
}
const countExcluded = (source: string, rs: Row[], into: Record<string, number>) => {
  for (const r of rs) {
    if (r.status === "dead" || r.status === "alive") continue;
    const key = `${source}:${r.status}:${r.reason || "none"}`;
    into[key] = (into[key] ?? 0) + 1;
  }
};

const a24 = cells(24, rows24);
const a72 = cells(72, rows72);
const rates168: Record<string, Cell> = {};
const card168: Record<string, CardCell> = {};
for (const [k, v] of Object.entries(a72.rates)) rates168[k.replace(/^72/, "168")] = v;
for (const [k, v] of Object.entries(a72.card)) card168[k.replace(/^72/, "168")] = v;
const rates = { ...a24.rates, ...a72.rates, ...rates168 };
if (HEADS.some((h) => rates[h] === undefined)) throw new Error("a head has no resolved rows");
const smallHeads = HEADS.filter((h) => (rates[h]?.n ?? 0) < MIN_N);

const loss = (r: Row) => Math.min(1, Math.max(0, 1 - r.ratio));
function lossTable(status: "dead" | "alive", fallback: number) {
  const rs = resolved(rows24).filter((r) => r.status === status && Number.isFinite(r.ratio));
  const mean = (xs: Row[]) => Math.round((xs.reduce((s, r) => s + loss(r), 0) / xs.length) * 1e6) / 1e6;
  const by: Record<string, number> = {};
  for (const key of [...new Set(rs.map((r) => `${r.dex}|${r.quote}`))].sort()) {
    const xs = rs.filter((r) => `${r.dex}|${r.quote}` === key);
    if (xs.length >= MIN_N) by[key] = mean(xs);
  }
  return { by_cohort: by, default: rs.length ? mean(rs) : fallback, n: rs.length };
}
const lgd = lossTable("dead", 0.9);
const ls = lossTable("alive", 0.1);

const excluded: Record<string, number> = {};
countExcluded("24h", rows24, excluded);
countExcluded("72h", rows72, excluded);
for (const [k, n] of Object.entries(r72.excluded ?? {})) if (k.startsWith("pool:")) excluded[`72h:${k}`] = n;
if (r72.pools_unprocessed) excluded["72h:pool:unprocessed"] = r72.pools_unprocessed;

const OBS24 = arg("--obs24", join(DATA, "m0-pilot-obs-24h.json"));
read(OBS24); // hashed for provenance (24 h pilot end observations behind the delisted labels)
const dataPaths = [COHORT, OBS24, LABELS24, RATES72];
const card = {
  cells: { ...a24.card, ...a72.card, ...card168 },
  pilot_last_wave: cohort.waves.at(-1) ?? null,
  labelled_at_24h: l24.labelled_at ?? null,
  estimated_at_72h: r72.estimated_at ?? null,
  sampling: {
    h24: "M0 pilot cohort (m0-pilot.ts tick waves; deviations listed in that script)",
    h72: r72.sampling ?? null,
    h72_stopped_by_cap: r72.stopped_by_cap ?? false,
    h72_credits: r72.credits ?? null,
  },
  deviations_72h: [
    "no reserve scope filter (reserve at t0 not observable)",
    "label conditions 1 (price) and 3 (inactivity) only",
    "one OHLCV attempt at estimation time",
    "quotes wSOL/USDC only (no rwa_stock pass)",
    "rows whose trades could not be fetched are excluded and counted",
  ],
  scripts: ["tools/probe/scripts/m0-pilot.ts", "tools/probe/scripts/m0-72h.ts", "tools/probe/scripts/m0-export.ts"],
  data: dataPaths.map(repoPath),
  data_sha256: Object.fromEntries(
    dataPaths.map((p) => [repoPath(p), createHash("sha256").update(bytesOf.get(p) ?? Buffer.alloc(0)).digest("hex")]),
  ),
  excluded,
  small_head_cells: smallHeads,
  placeholder_168h: true,
  lgd_rows: lgd.n,
  survivor_loss_rows: ls.n,
};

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
  card,
};
const model = { ...body, model_hash: await computeModelHash(body) };
await loadModel(model); // same validation the engine runs
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "model.json"), `${JSON.stringify(model, null, 1)}\n`);

// model-card.md: rendered from model.card only.
const esc = (k: string) => k.replaceAll("|", "\\|");
const table = (h: string) =>
  Object.entries(card.cells)
    .filter(([k]) => k === h || k.startsWith(`${h}|`))
    .map(
      ([k, c]) =>
        `| \`${esc(k)}\` | ${c.n} | ${c.pools} | ${c.deaths} | ${
          c.n >= MIN_N ? "used" : k === h ? "used as is (flagged)" : "falls back"
        } |`,
    )
    .join("\n");
const md = `# Model card — M0 (frozen baseline A)

This file renders the \`card\` object inside \`model.json\`; that object is covered by \`model_hash\`.

- model_hash: \`${model.model_hash}\`
- kind: rates (base rate per head × DEX × offset bucket; protocol P1 §5–§6), feature version F1, label version L1
- 24 h head: M0 pilot, last wave used ${card.pilot_last_wave ?? "n/a"}; labelled at ${card.labelled_at_24h ?? "n/a"}
- 72 h head: estimated at ${card.estimated_at_72h ?? "n/a"}${card.sampling.h72_stopped_by_cap ? " (stopped at the credit cap)" : ""}
- 168 h head: **placeholder**, a copy of the 72 h rates; not an estimate of the 7-day rate and expected to be too low
- Cells with n < ${MIN_N} fall back (head × DEX, then head). Head cells with n < ${MIN_N}: ${
  smallHeads.length ? `**${smallHeads.join(", ")}** (used as is, \`allow_small_head_cells\`)` : "none"
}
- LGD default ${lgd.default} (${lgd.n} dead pilot rows); survivor loss default ${ls.default} (${ls.n} alive rows)

## 72 h sampling

\`\`\`json
${JSON.stringify(card.sampling.h72, null, 1)}
\`\`\`

Declared deviations (72 h head, protocol §5): ${card.deviations_72h.join("; ")}.

## Exclusions

| source:status:reason | rows |
|---|---|
${Object.entries(excluded)
  .sort(([a], [b]) => (a < b ? -1 : 1))
  .map(([k, n]) => `| ${k} | ${n} |`)
  .join("\n")}

${HEADS.map(
  (h) => `## ${h} h cells${h === "168" ? " (copy of 72 h)" : ""}

| cell | rows | pools | deaths | inference |
|---|---|---|---|---|
${table(h)}
`,
).join("\n")}
## Provenance

Scripts: ${card.scripts.map((s) => `\`${s}\``).join(", ")}.

| data file | sha256 |
|---|---|
${Object.entries(card.data_sha256)
  .map(([p, h]) => `| \`${p}\` | \`${h}\` |`)
  .join("\n")}
`;
writeFileSync(join(OUT, "model-card.md"), md);
console.log(JSON.stringify({ model_hash: model.model_hash, out: OUT, small_head_cells: smallHeads, excluded }));
