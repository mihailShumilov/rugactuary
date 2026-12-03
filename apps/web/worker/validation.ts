/**
 * Out-of-sample validation entries (protocol P1 §6, §8.1) per (head, model hash), from published scorings.
 *
 * Source (ADR 003, "Validation in the API"): `rugml evaluate` writes report.json and appends the hash to the committed
 * ledger docs/decisions/data/validation-ledger.json. The operator publishes both, unchanged, to R2 PUBLIC:
 * `public/validation/ledger.json` and `public/validation/<model_hash>.json`. A report is used only if its SHA-256
 * equals the ledger's `report_sha256` for that hash. Pure: the caller reads the files and hashes them.
 */
import { HEADS_H, type HeadH, type ValidationEntry } from "@rug-actuary/core";
import { z } from "zod";

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (e) {
    if (e instanceof SyntaxError) return null;
    throw e;
  }
}

const Ledger = z.record(
  z.string(),
  z.object({ scored_at: z.string(), report_sha256: z.string().regex(/^[0-9a-f]{64}$/) }),
);
const Ci = z.object({ lo: z.number().nullable(), hi: z.number().nullable() });
const ReportHead = z.discriminatedUnion("status", [
  z.object({ status: z.literal("not yet evaluable"), rows: z.number().int(), pools: z.number().int() }),
  z.object({
    status: z.literal("insufficient sample"),
    sample: z.object({ rows: z.number().int(), pools: z.number().int(), events: z.number().int() }),
  }),
  z.object({
    status: z.literal("evaluated"),
    sample: z.object({ rows: z.number().int(), pools: z.number().int(), events: z.number().int() }),
    models: z.object({ main: z.object({ brier: z.number().nullable(), brier_ci95: Ci }) }),
    paired_delta_brier: z.object({
      main_minus_baseline_a: z.object({ delta: z.number().nullable(), ci95: Ci }).optional(),
    }),
  }),
]);
const Report = z.object({ model_hash: z.string(), heads: z.record(z.string(), ReportHead) });

export type ValidationInputs = {
  /** Every committed model hash. */
  hashes: readonly string[];
  /** model.json `kind` per hash (null when the model file is missing). */
  kinds: ReadonlyMap<string, string | null>;
  ledgerText: string | null;
  reports: ReadonlyMap<string, { text: string; sha256: string }>;
  /** Public URL of a hash's report. */
  reportUrl: (hash: string) => string;
};

const est = (value: number | null, ci: { lo: number | null; hi: number | null }) =>
  value === null ? null : { value, lo: ci.lo, hi: ci.hi };

function blank(h: HeadH, hash: string, status: ValidationEntry["status"], note: string): ValidationEntry {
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
    note,
  };
}

export function validationEntries(i: ValidationInputs): ValidationEntry[] {
  const ledger = (() => {
    if (i.ledgerText === null) return {};
    const r = Ledger.safeParse(safeJson(i.ledgerText));
    return r.success ? r.data : {};
  })();
  const out: ValidationEntry[] = [];
  for (const h of HEADS_H) {
    for (const hash of i.hashes) {
      if (i.kinds.get(hash) === "rates") {
        out.push(blank(h, hash, "not_applicable", "Baseline A (rates) model: it has no validation fold."));
        continue;
      }
      const entry = ledger[hash];
      const file = i.reports.get(hash);
      if (!entry || !file) {
        out.push(blank(h, hash, "not_scored", "No validation report has been published for this hash."));
        continue;
      }
      if (file.sha256 !== entry.report_sha256) {
        out.push(blank(h, hash, "not_scored", "The published report does not match the ledger's SHA-256."));
        continue;
      }
      const parsed = Report.safeParse(safeJson(file.text));
      const head = parsed.success && parsed.data.model_hash === hash ? parsed.data.heads[String(h)] : undefined;
      if (!head) {
        out.push(blank(h, hash, "not_scored", "The published report has no readable entry for this head."));
        continue;
      }
      const common = { h, model_hash: hash, scored_at: entry.scored_at, report_url: i.reportUrl(hash) };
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
      } else if (head.status === "insufficient sample") {
        out.push({
          ...common,
          status: "insufficient_sample",
          n: head.sample.rows,
          pools: head.sample.pools,
          deaths: head.sample.events,
          brier: null,
          delta_brier_a: null,
          note: "Below the protocol §7 minimum sample: n and events only.",
        });
      } else {
        const d = head.paired_delta_brier.main_minus_baseline_a;
        out.push({
          ...common,
          status: "reported",
          n: head.sample.rows,
          pools: head.sample.pools,
          deaths: head.sample.events,
          brier: est(head.models.main.brier, head.models.main.brier_ci95),
          delta_brier_a: d ? est(d.delta, d.ci95) : null,
          note: "Descriptive; scored once on the out-of-sample fold.",
        });
      }
    }
  }
  return out;
}
