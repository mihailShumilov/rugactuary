/**
 * Guards for an `RA1|model` commit (protocol P1 §5 Replacements, §7 no-revert rule).
 *
 * - The predecessor named in the memo must be the active hash (`MODEL_HASH`): a pre-specified replacement such as
 *   M0.1 is committed only while M0 is still active.
 * - No forks: no other `RA1|model` batch may be in flight, and no non-failed one may already name the same
 *   predecessor. This and the active-hash check hold at any time, also after the analysis time.
 * - Before the analysis time, no rates hash may follow a non-rates hash, and no hash may make a head H ∈ {24, 72}
 *   `baseline_a` once a committed hash had H trained. Checked with core `modelOrderViolations` over every committed
 *   hash (records in confirmed commit batches, confirmed protocol / model memos) plus the candidate at `now`.
 * - Fail closed: every committed hash and the candidate must have a verified model.json.
 */
import { CONFIRMATORY_ANALYSIS_AT, modelOrderViolations } from "@rug-actuary/core";
import { parseMemo } from "@rug-actuary/solana";
import { z } from "zod";
import { verifiedModels } from "../resolver/metrics";

const Commit = z.object({ model_hash: z.string(), committed_at: z.number().int() });

/** Every committed model hash with the block times at which it committed (records and model / protocol memos). */
async function committedModels(db: D1Database): Promise<{ model_hash: string; committedAt: number }[]> {
  const res = await db
    .prepare(
      `SELECT p.model_hash AS model_hash, MIN(b.block_time) AS committed_at, MAX(b.block_time) AS last_at
       FROM predictions p JOIN batches b ON b.batch_id = p.batch_id AND b.kind = 'commit' AND b.status = 'confirmed'
       WHERE p.status = 'committed' AND b.block_time IS NOT NULL GROUP BY p.model_hash
       UNION ALL
       SELECT model_hash, block_time AS committed_at, block_time AS last_at FROM batches
       WHERE kind IN ('protocol', 'model') AND status = 'confirmed' AND model_hash IS NOT NULL
         AND block_time IS NOT NULL`,
    )
    .all();
  const rows = z.array(Commit.extend({ last_at: z.number().int() })).parse(res.results);
  // First and last commit per hash are enough for the no-revert rule (it compares each hash's commits with the
  // first commit of a hash of the other class).
  return rows.flatMap((r) => [
    { model_hash: r.model_hash, committedAt: r.committed_at },
    { model_hash: r.model_hash, committedAt: r.last_at },
  ]);
}

const ModelBatch = z.object({ model_hash: z.string().nullable(), memo: z.string(), status: z.string() });

/**
 * No forks in the model chain: refuse while another `RA1|model` batch is not yet confirmed, or when a non-failed
 * `RA1|model` batch already names the same predecessor. The batch of this very hash is exempt (an idempotent resume
 * of the same memo, which `commitModel` checks byte for byte).
 */
async function modelForkRefusal(db: D1Database, modelHash: string, prevModelHash: string): Promise<string | null> {
  const res = await db
    .prepare("SELECT model_hash, memo, status FROM batches WHERE kind = 'model' AND status != 'failed'")
    .all();
  const others = z
    .array(ModelBatch)
    .parse(res.results)
    .filter((b) => b.model_hash !== modelHash);
  const inFlight = others.find((b) => b.status !== "confirmed");
  if (inFlight) return `another RA1|model batch is not yet confirmed (${(inFlight.model_hash ?? "?").slice(0, 12)})`;
  const sibling = others.find((b) => {
    const m = parseMemo(b.memo);
    return m?.kind === "model" && m.prev12 === prevModelHash.slice(0, 12);
  });
  if (sibling)
    return `predecessor ${prevModelHash.slice(0, 12)} is already replaced by ${(sibling.model_hash ?? "?").slice(0, 12)}`;
  return null;
}

/**
 * ADR 011 §4: from its pre-declaration (10 Dec 00:00 UTC) until 12 Dec 19:00 UTC no `RA1|model` memo is sent, so
 * every record of a replacement (built only after its memo confirms) has s > 12 Dec 19:00 UTC and is outside the §7
 * confirmatory test (e ≤ 13 Dec 18:00 UTC).
 */
export const MODEL_MEMO_BLACKOUT = { from: 1_796_860_800, until: 1_797_102_000 } as const;

export function modelMemoBlackoutRefusal(
  now: number,
  w: { from: number; until: number } = MODEL_MEMO_BLACKOUT,
): string | null {
  return now >= w.from && now < w.until
    ? "ADR 011: no model memo before 2026-12-12 19:00 UTC (keeps the replacement out of the confirmatory test)"
    : null;
}

/** Null when `modelHash` may be committed in an `RA1|model` memo after `prevModelHash`; otherwise the reason. */
export async function modelCommitRefusal(
  env: { DB: D1Database; PUBLIC: R2Bucket; MODEL_HASH?: string },
  a: { modelHash: string; prevModelHash: string; now: number; analysisAt?: number },
): Promise<string | null> {
  const blackout = modelMemoBlackoutRefusal(a.now);
  if (blackout !== null) return blackout;
  if (!env.MODEL_HASH) return "MODEL_HASH is not set: no active model to replace";
  if (a.prevModelHash !== env.MODEL_HASH)
    return `prev_model_hash ${a.prevModelHash.slice(0, 12)} is not the active hash ${env.MODEL_HASH.slice(0, 12)}`;
  if (a.modelHash === a.prevModelHash) return "model_hash equals the active hash";
  const fork = await modelForkRefusal(env.DB, a.modelHash, a.prevModelHash);
  if (fork !== null) return fork;
  // The active-hash and no-fork checks above apply at any time, also after the analysis time; only the §7
  // no-revert rule below is bounded by the analysis time.
  const analysisAt = a.analysisAt ?? CONFIRMATORY_ANALYSIS_AT;
  if (a.now >= analysisAt) return null;
  const commits = await committedModels(env.DB);
  const { models, unverified, errors } = await verifiedModels(env.PUBLIC, [
    ...commits.map((c) => c.model_hash),
    a.modelHash,
  ]);
  if (unverified.length) return `model.json does not verify: ${errors.join("; ")}`;
  const violations = modelOrderViolations(
    [...commits, { model_hash: a.modelHash, committedAt: a.now }],
    models,
    analysisAt,
  ).filter((v) => v.model_hash === a.modelHash);
  if (violations.length)
    return `protocol §7 no-revert rule: ${violations.map((v) => (v.h === null ? v.rule : `${v.rule} (${v.h} h)`)).join(", ")}`;
  return null;
}
