/**
 * Sends the `RA1|confirmatory` memo for the stored confirmatory result without an operator (ADR 003, addendum of
 * 13 Dec 2026). It only reads the stored row: the result is computed once by `runConfirmatoryOnce` and is immutable.
 * The memo is sent whatever the status is (beats, does not beat, not evaluable, protocol failure).
 */
import { CONFIRMATORY_ANALYSIS_AT, ConfirmatoryResult, confirmatoryResultSha256 } from "@rug-actuary/core";
import { z } from "zod";
import { type CommitResult, commitConfirmatory, confirmatoryBatchId } from "./committer";
import type { CommitterDeps } from "./ports";

const StoredRow = z.object({ json: z.string() });

/** Null when there is nothing to do: before the analysis time, no stored result yet, or the memo is confirmed. */
export async function autoCommitConfirmatory(
  db: D1Database,
  makeDeps: () => Promise<CommitterDeps>,
  now: number,
  analysisAt: number = CONFIRMATORY_ANALYSIS_AT,
): Promise<CommitResult | null> {
  if (now < analysisAt) return null;
  const raw = await db.prepare("SELECT json FROM confirmatory_results WHERE analysis_at = ?").bind(analysisAt).first();
  if (!raw) return null;
  const done = await db
    .prepare("SELECT 1 AS x FROM batches WHERE batch_id = ? AND status = 'confirmed'")
    .bind(confirmatoryBatchId(analysisAt))
    .first();
  if (done) return null;
  const result = ConfirmatoryResult.parse(JSON.parse(StoredRow.parse(raw).json));
  return commitConfirmatory(await makeDeps(), { analysisAt, resultSha256: await confirmatoryResultSha256(result) });
}
