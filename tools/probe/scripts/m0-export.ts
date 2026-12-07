/**
 * Build M0 / M0.1 (frozen baseline A, protocol P1 §5 "Cold start") as model.json + model-card.md. Offline.
 *
 *   M0:   pnpm probe:run tools/probe/scripts/m0-export.ts [--labels24 <p>] [--obs24 <p>] [--rates72 <p>] [--out <dir>]
 *   M0.1: pnpm probe:run tools/probe/scripts/m0-export.ts --h72-from-pilot <labels72> [--obs72 <p>] [--out <dir>] …
 *
 * Inputs (defaults under docs/decisions/data/): m0-pilot-cohort.json (quotes, waves), m0-pilot-labels-24h.json
 * (`m0-pilot.ts label 24`), m0-pilot-obs-24h.json (hashed for provenance), and optionally m0-72h-labels.json
 * (`m0-72h.ts`; DESCRIPTIVE ONLY, never used for a rate — protocol §5; included when the file exists or
 * `--rates72` is given).
 *
 * Rates (protocol §5 "72 h and 7-day heads", "M0.1"):
 * - 24 h table from the pilot 24 h labels: cells `24|dex|offset`, `24|dex`, `24` with {p = deaths / n, n}.
 * - M0: the 72 h and 168 h heads are copies of the 24 h table (leading `24` replaced): placeholders.
 * - M0.1 (`--h72-from-pilot`): the 72 h table is built the same way from the pilot 72 h labels; 168 h is a copy of
 *   that 72 h table. Nothing else differs.
 * Only dead / alive rows count; others are counted in `card.excluded`. Inference skips cells with n < 30; a head
 * cell with n < 30 is used as is and flagged (`allow_small_head_cells`, `card.small_head_cells`; §6).
 * LGD / survivor loss: mean clip(1 − end_price_ratio, 0, 1) of dead / alive 24 h pilot rows with a finite ratio,
 * by cohort `${dex}|${quote}` when it has ≥ 30 such rows; defaults = pooled means (0.9 / 0.1 when none).
 *
 * The model card is the `card` object INSIDE model.json, so model_hash covers it; model-card.md renders it.
 * Upload model.json to R2 PUBLIC `public/models/<model_hash>.json` and set MODEL_HASH.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { computeModelHash, loadModel } from "../../../packages/core/src/model";

const ROOT = new URL("../../..", import.meta.url).pathname;
const DATA = join(ROOT, "docs", "decisions", "data");
const args = process.argv.slice(2);
const has = (name: string) => args.includes(name);
const arg = (name: string, dflt: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? (args[i + 1] ?? dflt) : dflt;
};
const COHORT = arg("--cohort", join(DATA, "m0-pilot-cohort.json"));
const LABELS24 = arg("--labels24", join(DATA, "m0-pilot-labels-24h.json"));
const OBS24 = arg("--obs24", join(DATA, "m0-pilot-obs-24h.json"));
const RATES72 = arg("--rates72", join(DATA, "m0-72h-labels.json"));
const USE_RATES72 = !has("--no-rates72") && (has("--rates72") || existsSync(RATES72));
const LABELS72 = has("--h72-from-pilot") ? arg("--h72-from-pilot", "") : null;
const OBS72 = arg("--obs72", join(DATA, "m0-pilot-obs-72h.json"));
const M01 = LABELS72 !== null;
const OUT = arg("--out", join(DATA, M01 ? "m0.1" : "m0"));
/** M0.1: take lgd / survivor_loss verbatim from this model.json (protocol §5 "Nothing else changes"). */
const LOSSES_FROM = has("--losses-from") ? arg("--losses-from", "") : null;
/** A JSON object recorded verbatim as `card.m01` (deviations, timing, merge rule); hashed with the model. */
const DEVIATION = has("--deviation") ? arg("--deviation", "") : null;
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

const cohort = read(COHORT) as {
  waves: string[];
  rows: Array<{ pool: string; offset_h: number; quote: string; s: number }>;
};
const quoteOf = new Map(cohort.rows.map((r) => [`${r.pool}:${r.offset_h}`, r.quote]));
type Labels = { labels: Json[]; labelled_at?: unknown };
const l24 = read(LABELS24) as Labels;
read(OBS24); // provenance: 24 h pilot end observations behind the delisted labels
const l72 = LABELS72 ? (read(LABELS72) as Labels) : null;
if (l72) read(OBS72);
type R72 = {
  rows: Json[];
  estimated_at?: string;
  credits?: number;
  sampling?: Json;
  excluded?: Record<string, number>;
  stopped_by_cap?: boolean;
  pools_unprocessed?: number;
};
const r72 = USE_RATES72 ? (read(RATES72) as R72) : null;

const toRow = (x: Json, quote: string | undefined): Row => ({
  pool: String(x.pool),
  dex: String(x.dex),
  quote: quote ?? String(x.quote ?? "?"),
  offset_h: Number(x.offset_h),
  status: String(x.status),
  reason: String(x.reason ?? ""),
  ratio: Number(x.end_price_ratio),
});
const pilotRows = (l: Labels) => l.labels.map((x) => toRow(x, quoteOf.get(`${x.pool}:${x.offset_h}`)));
const rows24 = pilotRows(l24);
const rows72p = l72 ? pilotRows(l72) : [];
const rows72m = r72 ? r72.rows.map((x) => toRow(x, undefined)) : [];
const resolved = (rs: Row[]) => rs.filter((r) => r.status === "dead" || r.status === "alive");

type Cell = { p: number; n: number };
type CardCell = { n: number; pools: number; deaths: number };
type Table = { rates: Record<string, Cell>; card: Record<string, CardCell> };
function cells(h: number, rs: Row[]): Table {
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
/** Copy a head's table to another head: replace the leading `${from}` of every key. */
function copyHead(t: Table, from: string, to: string): Table {
  const re = new RegExp(`^${from}(?=\\||$)`);
  const rates: Record<string, Cell> = {};
  const card: Record<string, CardCell> = {};
  for (const [k, v] of Object.entries(t.rates)) rates[k.replace(re, to)] = v;
  for (const [k, v] of Object.entries(t.card)) card[k.replace(re, to)] = v;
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
const t72 = l72 ? cells(72, rows72p) : copyHead(a24, "24", "72");
const t168 = copyHead(t72, "72", "168");
const rates = { ...a24.rates, ...t72.rates, ...t168.rates };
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
const lgdComputed = lossTable("dead", 0.9);
const lsComputed = lossTable("alive", 0.1);
type LossJson = { by_cohort: Record<string, number>; default: number };
const lossesFrom = LOSSES_FROM ? (read(LOSSES_FROM) as { lgd: LossJson; survivor_loss: LossJson; model_hash: string }) : null;
const lgd = lossesFrom ? { ...lossesFrom.lgd, n: lgdComputed.n } : lgdComputed;
const ls = lossesFrom ? { ...lossesFrom.survivor_loss, n: lsComputed.n } : lsComputed;
const deviation = DEVIATION ? read(DEVIATION) : null;

const excluded: Record<string, number> = {};
countExcluded("24h", rows24, excluded);
if (l72) countExcluded("72h", rows72p, excluded);

let descriptive: Json | null = null;
if (r72) {
  const d72 = cells(72, rows72m);
  const ex: Record<string, number> = {};
  countExcluded("72h_megafilter", rows72m, ex);
  for (const [k, n] of Object.entries(r72.excluded ?? {})) if (k.startsWith("pool:")) ex[`72h_megafilter:${k}`] = n;
  if (r72.pools_unprocessed) ex["72h_megafilter:pool:unprocessed"] = r72.pools_unprocessed;
  descriptive = {
    cells: d72.card,
    excluded: ex,
    sampling: r72.sampling ?? null,
    estimated_at: r72.estimated_at ?? null,
    stopped_by_cap: r72.stopped_by_cap ?? false,
    credits: r72.credits ?? null,
    deviations: [
      "no reserve scope filter (reserve at t0 not observable)",
      "label conditions 1 (price) and 3 (inactivity) only",
      "one OHLCV attempt at estimation time",
      "quotes wSOL/USDC only (no rwa_stock pass)",
      "rows whose trades could not be fetched are excluded and counted",
    ],
    note: "not used for any rate; trades_6h is a lower bound (early-stop paging)",
  };
}

const dataPaths = [
  COHORT,
  OBS24,
  LABELS24,
  ...(l72 && LABELS72 ? [OBS72, LABELS72] : []),
  ...(r72 ? [RATES72] : []),
  ...(LOSSES_FROM ? [LOSSES_FROM] : []),
  ...(DEVIATION ? [DEVIATION] : []),
];
// P1 §5: the card lists the last wave USED, i.e. the latest capture wave that has a labelled 24 h row. A row belongs to
// the latest wave captured at or before its s (+10 min for capture lag).
const waveTs = cohort.waves.map((w) => Date.parse(w) / 1000);
// Rows are keyed by pool:offset_h (a pool can be in the cohort at two offsets).
const sOf = new Map(cohort.rows.map((r) => [`${r.pool}:${r.offset_h}`, r.s]));
const labelKeys = (l24.labels as Array<{ pool: string; offset_h: number }>).map((l) => `${l.pool}:${l.offset_h}`);
const usedWaves = new Set<number>();
for (const k of labelKeys) {
  const sv = sOf.get(k);
  if (sv === undefined) continue;
  let idx = -1;
  waveTs.forEach((t, i) => {
    if (t <= sv + 600) idx = i;
  });
  if (idx >= 0) usedWaves.add(idx);
}
const usedIdx = [...usedWaves].sort((a, b) => a - b);
const usedS = labelKeys.map((k) => sOf.get(k)).filter((x): x is number => x !== undefined);
const PLACEHOLDER_24 = "copy of the 24 h table (protocol §5)";
const card = {
  cells: { ...a24.card, ...t72.card, ...t168.card },
  pilot_last_wave: usedIdx.length ? (cohort.waves[usedIdx.at(-1) ?? 0] ?? null) : null,
  pilot_waves_used: usedIdx.length,
  pilot_waves_captured: cohort.waves.length,
  pilot_s_window: usedS.length
    ? { from: new Date(Math.min(...usedS) * 1000).toISOString(), to: new Date(Math.max(...usedS) * 1000).toISOString() }
    : null,
  h24: { source: "M0 pilot cohort (m0-pilot.ts; deviations listed in that script)", labelled_at: l24.labelled_at ?? null },
  ...(l72
    ? { h72: { source: "M0 pilot 72 h labels (protocol §5 M0.1)", labelled_at: l72.labelled_at ?? null } }
    : { placeholder_72h: PLACEHOLDER_24 }),
  placeholder_168h: l72 ? "copy of the 72 h table (protocol §5 M0.1)" : PLACEHOLDER_24,
  ...(descriptive ? { descriptive_72h_megafilter: descriptive } : {}),
  scripts: [
    "tools/probe/scripts/m0-pilot.ts",
    ...(r72 ? ["tools/probe/scripts/m0-72h.ts"] : []),
    "tools/probe/scripts/m0-export.ts",
  ],
  data: { backfill_rows: 0, files: dataPaths.map(repoPath) },
  data_sha256: Object.fromEntries(
    dataPaths.map((p) => [repoPath(p), createHash("sha256").update(bytesOf.get(p) ?? Buffer.alloc(0)).digest("hex")]),
  ),
  excluded,
  small_head_cells: smallHeads,
  lgd_rows: lgd.n,
  survivor_loss_rows: ls.n,
  ...(lossesFrom
    ? {
        losses_source: `lgd and survivor_loss copied verbatim from ${lossesFrom.model_hash} (protocol §5 "Nothing else changes")`,
        descriptive_only_losses: {
          note: "recomputed from this model's 24 h rows; NOT used",
          lgd: { by_cohort: lgdComputed.by_cohort, default: lgdComputed.default, n: lgdComputed.n },
          survivor_loss: { by_cohort: lsComputed.by_cohort, default: lsComputed.default, n: lsComputed.n },
        },
      }
    : {}),
  ...(deviation ? { m01: deviation } : {}),
};

const body: Json = {
  format: "rug-actuary-model/v1",
  model_id: M01 ? "M0.1" : "M0",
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
const rowsOf = (cs: Record<string, CardCell>, h: string, inference: boolean) =>
  Object.entries(cs)
    .filter(([k]) => k === h || k.startsWith(`${h}|`))
    .map(
      ([k, c]) =>
        `| \`${esc(k)}\` | ${c.n} | ${c.pools} | ${c.deaths} |${
          inference ? ` ${c.n >= MIN_N ? "used" : k === h ? "used as is (flagged)" : "falls back"} |` : ""
        }`,
    )
    .join("\n");
const headLine = (h: "72" | "168") =>
  h === "72"
    ? l72
      ? `- 72 h head: pilot 72 h labels, labelled at ${fmtAt(l72.labelled_at)}`
      : "- 72 h head: **placeholder: 24 h table** (not an estimate of the 72 h rate; expected to be too low)"
    : l72
      ? "- 168 h head: **placeholder: 72 h table** (not an estimate of the 7-day rate; expected to be too low)"
      : "- 168 h head: **placeholder: 24 h table** (not an estimate of the 7-day rate; expected to be too low)";
const fmtAt = (v: unknown) => (typeof v === "string" ? v : v === undefined || v === null ? "n/a" : JSON.stringify(v));
const exTable = (ex: Record<string, number>) =>
  Object.keys(ex).length === 0
    ? "| none (no unresolvable or other excluded rows) | 0 |"
    : Object.entries(ex)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, n]) => `| ${k} | ${n} |`)
    .join("\n");
const md = `# Model card — ${M01 ? "M0.1" : "M0"} (frozen baseline A)

This file renders the \`card\` object inside \`model.json\`; that object is covered by \`model_hash\`.

- model_hash: \`${model.model_hash}\`
- kind: rates (base rate per head × DEX × offset bucket; protocol P1 §5–§6), feature version F1, label version L1
- 24 h head: M0 pilot, last wave used ${card.pilot_last_wave ?? "n/a"} (${card.pilot_waves_used} of ${card.pilot_waves_captured} captured waves; prediction times ${card.pilot_s_window?.from ?? "n/a"} to ${card.pilot_s_window?.to ?? "n/a"}, so the rows are strongly correlated); labelled at ${fmtAt(card.h24.labelled_at)}
${headLine("72")}
${headLine("168")}
- Cells with n < ${MIN_N} fall back (head × DEX, then head). Head cells with n < ${MIN_N}: ${
  smallHeads.length ? `**${smallHeads.join(", ")}** (used as is, \`allow_small_head_cells\`)` : "none"
}
- LGD default ${lgd.default}; survivor loss default ${ls.default}${
  lossesFrom ? ` (copied verbatim from ${lossesFrom.model_hash}; protocol §5 "Nothing else changes")` : ` (${lgd.n} dead pilot rows, ${ls.n} alive rows)`
}
${deviation ? `\n## M0.1 deviation and notes\n\n\`\`\`json\n${JSON.stringify(deviation, null, 1)}\n\`\`\`\n` : ""}

## Exclusions

| source:status:reason | rows |
|---|---|
${exTable(excluded)}

${HEADS.map(
  (h) => `## ${h} h cells${h === "24" ? "" : h === "72" && l72 ? "" : ` (${h === "168" && l72 ? "copy of 72 h" : "copy of 24 h"})`}

| cell | rows | pools | deaths | inference |
|---|---|---|---|---|
${rowsOf(card.cells, h, true)}
`,
).join("\n")}${
  descriptive && r72
    ? `
## Descriptive only: megafilter 72 h estimate (not used for any rate)

Estimated at ${r72.estimated_at ?? "n/a"}. Not used for any rate (protocol §5): the population has no reserve filter
and is dominated by pools far below the $25,000 scope. \`trades_6h\` is a lower bound (early-stop paging).
Deviations: ${(descriptive.deviations as string[]).join("; ")}.

\`\`\`json
${JSON.stringify(r72.sampling ?? null, null, 1)}
\`\`\`

| cell | rows | pools | deaths |
|---|---|---|---|
${rowsOf(descriptive.cells as Record<string, CardCell>, "72", false)}

| source:status:reason | rows |
|---|---|
${exTable(descriptive.excluded as Record<string, number>)}
`
    : ""
}
## Provenance

Scripts: ${card.scripts.map((s) => `\`${s}\``).join(", ")}.

| data file | sha256 |
|---|---|
${Object.entries(card.data_sha256)
  .map(([p, h]) => `| \`${p}\` | \`${h}\` |`)
  .join("\n")}
`;
writeFileSync(join(OUT, "model-card.md"), md);
console.log(
  JSON.stringify({ model_id: body.model_id, model_hash: model.model_hash, out: OUT, small_head_cells: smallHeads }),
);
