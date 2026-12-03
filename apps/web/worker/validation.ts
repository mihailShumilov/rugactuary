/**
 * Out-of-sample validation entries (protocol P1 §6, §8.1) per (head, model hash), from published scorings.
 *
 * Source (ADR 003, "Validation in the API"): `rugml evaluate` writes report.json and appends the hash to the
 * git-committed ledger docs/decisions/data/validation-ledger.json. That ledger is bundled into the Worker at build time
 * and is the integrity anchor: a report published to R2 PUBLIC `public/validation/<model_hash>.json` is used only if
 * its SHA-256 equals the bundled ledger's `report_sha256` for that hash. Entries cover the union of committed hashes and
 * ledger hashes; a scored hash that never committed a forecast is flagged, and so is one scored before its model memo
 * confirmed. A report's "evaluated" head is re-checked against the protocol §7 minimum sample.
 */
import { HEADS_H, type HeadH, meetsMinimumSample, type ValidationEntry } from "@rug-actuary/core";
import { z } from "zod";
import bundledLedger from "../../../docs/decisions/data/validation-ledger.json";
import type { DataSource } from "./data/source";
import { validationReportKey } from "./data/source";

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (e) {
    if (e instanceof SyntaxError) return null;
    throw e;
  }
}

export const Ledger = z.record(
  z.string().regex(/^[0-9a-f]{64}$/),
  z.object({ scored_at: z.iso.datetime(), report_sha256: z.string().regex(/^[0-9a-f]{64}$/) }),
);
export type Ledger = z.infer<typeof Ledger>;

/** The git-committed ledger, bundled at build time (a malformed file fails the build's tests, not a request). */
export const BUNDLED_LEDGER: Ledger = Ledger.parse(bundledLedger);

const Ci = z.object({ lo: z.number().nullable(), hi: z.number().nullable() });
const Sample = z.object({
  rows: z.number().int(),
  pools: z.number().int(),
  events: z.number().int(),
  non_events: z.number().int().optional(),
});
const ReportHead = z.discriminatedUnion("status", [
  z.object({ status: z.literal("not yet evaluable"), rows: z.number().int(), pools: z.number().int() }),
  z.object({ status: z.literal("insufficient sample"), sample: Sample }),
  z.object({
    status: z.literal("evaluated"),
    sample: Sample,
    models: z.object({ main: z.object({ brier: z.number().nullable(), brier_ci95: Ci }) }),
    paired_delta_brier: z.object({
      main_minus_baseline_a: z.object({ delta: z.number().nullable(), ci95: Ci }).optional(),
    }),
  }),
]);
const Report = z.object({ model_hash: z.string(), heads: z.record(z.string(), ReportHead) });

export type ValidationInputs = {
  /** Every model hash with a committed forecast. */
  committed: readonly string[];
  ledger: Ledger;
  /** model.json `kind` per hash (null when the model file is missing). */
  kinds: ReadonlyMap<string, string | null>;
  reports: ReadonlyMap<string, { text: string; sha256: string }>;
  /** On-chain block time of the memo that committed each model hash (`RA1|model`, or the protocol memo for M0). */
  modelCommittedAt: ReadonlyMap<string, number>;
  /** Public URL of a hash's report. */
  reportUrl: (hash: string) => string;
};

const est = (value: number | null, ci: { lo: number | null; hi: number | null }) =>
  value === null ? null : { value, lo: ci.lo, hi: ci.hi };

function blank(
  h: HeadH,
  hash: string,
  status: ValidationEntry["status"],
  note: string,
  flags: ValidationEntry["flags"],
): ValidationEntry {
  return {
    h,
    model_hash: hash,
    status,
    n: null,
    pools: null,
    deaths: null,
    brier: null,
    delta_brier_a: null,
    scored_at: null,
    report_url: null,
    flags,
    note,
  };
}

export function validationEntries(i: ValidationInputs): ValidationEntry[] {
  const committed = new Set(i.committed);
  const hashes = [...new Set([...i.committed, ...Object.keys(i.ledger)])].sort();
  const out: ValidationEntry[] = [];
  for (const h of HEADS_H) {
    for (const hash of hashes) {
      const entry = i.ledger[hash];
      const flags: ValidationEntry["flags"] = [];
      if (!committed.has(hash)) flags.push("scored_not_committed");
      const committedAt = i.modelCommittedAt.get(hash);
      if (entry && committedAt !== undefined && Date.parse(entry.scored_at) / 1000 < committedAt)
        flags.push("scored_before_commit");
      if (i.kinds.get(hash) === "rates") {
        out.push(blank(h, hash, "not_applicable", "Baseline A (rates) model: it has no validation fold.", flags));
        continue;
      }
      const file = i.reports.get(hash);
      if (!entry || !file) {
        out.push(blank(h, hash, "not_scored", "No validation report has been published for this hash.", flags));
        continue;
      }
      if (file.sha256 !== entry.report_sha256) {
        out.push(
          blank(h, hash, "not_scored", "The published report does not match the committed ledger's SHA-256.", flags),
        );
        continue;
      }
      const parsed = Report.safeParse(safeJson(file.text));
      const head = parsed.success && parsed.data.model_hash === hash ? parsed.data.heads[String(h)] : undefined;
      if (!head) {
        out.push(blank(h, hash, "not_scored", "The published report has no readable entry for this head.", flags));
        continue;
      }
      const common = { h, model_hash: hash, scored_at: entry.scored_at, report_url: i.reportUrl(hash), flags };
      if (head.status === "not yet evaluable") {
        out.push({
          ...common,
          status: "not_yet_evaluable",
          n: head.rows,
          pools: head.pools,
          deaths: null,
          brier: null,
          delta_brier_a: null,
          note: "Fewer than 100 validation pools: the split is infeasible (protocol P1 §6).",
        });
        continue;
      }
      const { rows, pools, events } = head.sample;
      if (head.status === "insufficient sample" || !meetsMinimumSample(rows, pools, events)) {
        out.push({
          ...common,
          status: "insufficient_sample",
          n: rows,
          pools,
          deaths: events,
          brier: null,
          delta_brier_a: null,
          note:
            head.status === "evaluated"
              ? "The report scored this head, but its sample is below the protocol §7 minimum: n and events only."
              : "Below the protocol §7 minimum sample: n and events only.",
        });
        continue;
      }
      const d = head.paired_delta_brier.main_minus_baseline_a;
      out.push({
        ...common,
        status: "reported",
        n: rows,
        pools,
        deaths: events,
        brier: est(head.models.main.brier, head.models.main.brier_ci95),
        delta_brier_a: d ? est(d.delta, d.ci95) : null,
        note: "Descriptive; scored once on the out-of-sample fold.",
      });
    }
  }
  return out;
}

/** model.json `kind` per hash (null when missing or unreadable). */
async function modelKinds(source: DataSource, hashes: readonly string[]): Promise<Map<string, string | null>> {
  const Kind = z.object({ kind: z.string() });
  const out = new Map<string, string | null>();
  await Promise.all(
    hashes.map(async (hash) => {
      const raw = await source.getModelJson(hash);
      let kind: string | null = null;
      if (raw !== null) {
        try {
          kind = Kind.parse(JSON.parse(raw)).kind;
        } catch (e) {
          if (!(e instanceof SyntaxError || e instanceof z.ZodError)) throw e;
        }
      }
      out.set(hash, kind);
    }),
  );
  return out;
}

/** Block time of the confirmed memo committing each model hash: its `RA1|model` batch, else the protocol batch. */
async function modelCommitTimes(source: DataSource): Promise<Map<string, number>> {
  const [models, protocols] = await Promise.all([
    source.listBatches({ kind: "model", limit: 100, after: null }),
    source.listBatches({ kind: "protocol", limit: 100, after: null }),
  ]);
  const out = new Map<string, number>();
  for (const b of [...protocols, ...models]) {
    if (b.model_hash === null || b.block_time === null) continue;
    const prev = out.get(b.model_hash);
    if (prev === undefined || b.block_time < prev) out.set(b.model_hash, b.block_time);
  }
  return out;
}

/** Read everything `validationEntries` needs (model kinds, reports and their SHA-256, model commit times). */
export async function loadValidationEntries(
  source: DataSource,
  a: {
    committed: readonly string[];
    reportUrl: (hash: string) => string;
    sha256: (text: string) => Promise<string>;
    ledger?: Ledger;
  },
): Promise<ValidationEntry[]> {
  const ledger = a.ledger ?? BUNDLED_LEDGER;
  const hashes = [...new Set([...a.committed, ...Object.keys(ledger)])].sort();
  const [kinds, modelCommittedAt] = await Promise.all([modelKinds(source, hashes), modelCommitTimes(source)]);
  const reports = new Map<string, { text: string; sha256: string }>();
  await Promise.all(
    hashes
      .filter((h) => kinds.get(h) !== "rates" && ledger[h] !== undefined)
      .map(async (h) => {
        const text = await source.getPublicText(validationReportKey(h));
        if (text !== null) reports.set(h, { text, sha256: await a.sha256(text) });
      }),
  );
  return validationEntries({
    committed: a.committed,
    ledger,
    kinds,
    reports,
    modelCommittedAt,
    reportUrl: a.reportUrl,
  });
}
