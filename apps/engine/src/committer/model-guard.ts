/**
 * Guards for an `RA1|model` commit (protocol P1 §5 Replacements, §7 no-revert rule).
 *
 * - The predecessor named in the memo must be the active hash (`MODEL_HASH`): a pre-specified replacement such as
 *   M0.1 is committed only while M0 is still active.
 * - Before the analysis time, no rates hash may follow a non-rates hash, and no hash may make a head H ∈ {24, 72}
 *   `baseline_a` once a committed hash had H trained. Checked with core `modelOrderViolations` over every committed
 *   hash (records in confirmed commit batches, confirmed protocol / model memos) plus the candidate at `now`.
 * - Fail closed: every committed hash and the candidate must have a verified model.json.
 */
import { CONFIRMATORY_ANALYSIS_AT, modelOrderViolations } from "@rug-actuary/core";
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

/** Null when `modelHash` may be committed in an `RA1|model` memo after `prevModelHash`; otherwise the reason. */
export async function modelCommitRefusal(
  env: { DB: D1Database; PUBLIC: R2Bucket; MODEL_HASH?: string },
  a: { modelHash: string; prevModelHash: string; now: number; analysisAt?: number },
): Promise<string | null> {
  if (!env.MODEL_HASH) return "MODEL_HASH is not set: no active model to replace";
  if (a.prevModelHash !== env.MODEL_HASH)
    return `prev_model_hash ${a.prevModelHash.slice(0, 12)} is not the active hash ${env.MODEL_HASH.slice(0, 12)}`;
  if (a.modelHash === a.prevModelHash) return "model_hash equals the active hash";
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
