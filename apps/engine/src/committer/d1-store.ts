/** D1 adapter for the committer (Drizzle over packages/db schema). */
import { batches, decisionPoints, outcomes, predictions } from "@rug-actuary/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { type DrizzleD1Database, drizzle } from "drizzle-orm/d1";
import { z } from "zod";
import {
  type BatchRow,
  type BatchStatus,
  type CommitterStore,
  ConcurrencyConflict,
  type OutcomeRow,
  type PredictionRow,
  type SkipReason,
} from "./ports";

const BatchRowSchema = z.object({
  batchId: z.string(),
  kind: z.enum(["protocol", "commit", "resolve", "model", "confirmatory"]),
  createdAt: z.number().int(),
  n: z.number().int(),
  merkleRoot: z.string().nullable(),
  protocolHash: z.string().nullable(),
  modelHash: z.string().nullable(),
  memo: z.string(),
  txSig: z.string().nullable(),
  slot: z.number().int().nullable(),
  blockTime: z.number().int().nullable(),
  publicUrl: z.string().nullable(),
  status: z.enum(["built", "sent", "confirmed", "failed"]),
  lastValidBlockHeight: z.number().int().nullable(),
  sentAt: z.number().int().nullable(),
  error: z.string().nullable(),
  failures: z.number().int().nonnegative(),
});

const predictionCols = {
  id: predictions.id,
  batchId: predictions.batchId,
  poolAddress: predictions.poolAddress,
  offsetH: predictions.offsetH,
  t0: predictions.t0,
  recordJcs: predictions.recordJcs,
};

/** D1 limits bound parameters per statement; keep IN lists small. */
const CHUNK = 50;
const chunks = <T>(xs: readonly T[]): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += CHUNK) out.push(xs.slice(i, i + CHUNK));
  return out;
};

function changes(res: unknown): number {
  return (res as { meta?: { changes?: number } }).meta?.changes ?? 0;
}

export class D1CommitterStore implements CommitterStore {
  private readonly db: DrizzleD1Database;
  constructor(d1: D1Database) {
    this.db = drizzle(d1);
  }

  async getBatch(batchId: string): Promise<BatchRow | null> {
    const rows = await this.db.select().from(batches).where(eq(batches.batchId, batchId)).limit(1);
    return rows[0] ? BatchRowSchema.parse(rows[0]) : null;
  }

  async pendingPredictions(batchId: string): Promise<PredictionRow[]> {
    return this.db
      .select(predictionCols)
      .from(predictions)
      .where(and(eq(predictions.batchId, batchId), eq(predictions.status, "pending")));
  }

  async batchedPredictions(batchId: string): Promise<PredictionRow[]> {
    return this.db
      .select(predictionCols)
      .from(predictions)
      .where(and(eq(predictions.batchId, batchId), inArray(predictions.status, ["batched", "committed"])));
  }

  async resolveOutcomes(batchId: string): Promise<OutcomeRow[]> {
    return this.db
      .select({ predictionId: outcomes.predictionId, recordJcs: outcomes.recordJcs })
      .from(outcomes)
      .where(eq(outcomes.resolveBatchId, batchId));
  }

  async skipPredictions(rows: readonly PredictionRow[], reason: SkipReason): Promise<void> {
    for (const part of chunks(rows)) {
      const ids = part.map((r) => r.id);
      await this.db.batch([
        this.db
          .update(predictions)
          .set({ status: "skipped", skipReason: reason })
          .where(and(inArray(predictions.id, ids), inArray(predictions.status, ["pending", "batched"]))),
        ...part.map((r) =>
          this.db
            .update(decisionPoints)
            .set({ status: "skipped", reason })
            .where(and(eq(decisionPoints.poolAddress, r.poolAddress), eq(decisionPoints.offsetH, r.offsetH))),
        ),
      ]);
    }
  }

  async insertBuiltBatch(row: BatchRow, includedIds: readonly string[]): Promise<void> {
    const insert = this.db.insert(batches).values({ ...row, status: "built" });
    const updates = chunks(includedIds).map((ids) =>
      this.db
        .update(predictions)
        .set({ status: "batched" })
        .where(and(inArray(predictions.id, ids), eq(predictions.status, "pending"))),
    );
    try {
      await this.db.batch([insert, ...updates]);
    } catch (e) {
      // The batch is atomic: on a primary-key clash nothing was written. Distinguish a lost race from other errors.
      if (await this.batchExists(row.batchId))
        throw new ConcurrencyConflict(`${row.batchId}: already built by another run`);
      throw e;
    }
  }

  private async batchExists(batchId: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: batches.batchId })
      .from(batches)
      .where(eq(batches.batchId, batchId))
      .limit(1);
    return rows.length > 0;
  }

  async recordFailure(batchId: string, error: string): Promise<number> {
    const rows = await this.db
      .update(batches)
      .set({ failures: sql`${batches.failures} + 1`, error: error.slice(0, 500) })
      .where(eq(batches.batchId, batchId))
      .returning({ failures: batches.failures });
    return rows[0]?.failures ?? 0;
  }

  async markSent(
    batchId: string,
    expect: { status: BatchStatus; txSig: string | null },
    sent: { txSig: string; lastValidBlockHeight: number; sentAt: number },
  ): Promise<void> {
    const res = await this.db
      .update(batches)
      .set({ status: "sent", ...sent })
      .where(
        and(
          eq(batches.batchId, batchId),
          eq(batches.status, expect.status),
          expect.txSig === null ? isNull(batches.txSig) : eq(batches.txSig, expect.txSig),
        ),
      )
      .run();
    if (changes(res) !== 1) throw new ConcurrencyConflict(`${batchId}: status moved before send`);
  }

  async markConfirmed(batchId: string, txSig: string, at: { slot: number; blockTime: number }): Promise<void> {
    const [res] = await this.db.batch([
      this.db
        .update(batches)
        .set({ status: "confirmed", slot: at.slot, blockTime: at.blockTime, error: null, failures: 0 })
        .where(and(eq(batches.batchId, batchId), eq(batches.txSig, txSig), eq(batches.status, "sent"))),
      this.db
        .update(predictions)
        .set({ status: "committed" })
        .where(and(eq(predictions.batchId, batchId), eq(predictions.status, "batched"))),
    ]);
    if (changes(res) !== 1) throw new ConcurrencyConflict(`${batchId}: not in sent state with ${txSig}`);
  }

  async markFailed(batchId: string, error: string, skipReason: SkipReason | null): Promise<void> {
    const failBatch = this.db
      .update(batches)
      .set({ status: "failed", error })
      .where(and(eq(batches.batchId, batchId), inArray(batches.status, ["built", "sent"])));
    if (skipReason === null) {
      await failBatch.run();
      return;
    }
    await this.db.batch([
      failBatch,
      this.db
        .update(decisionPoints)
        .set({ status: "skipped", reason: skipReason })
        .where(
          sql`(${decisionPoints.poolAddress}, ${decisionPoints.offsetH}) IN (SELECT ${predictions.poolAddress}, ${predictions.offsetH} FROM ${predictions} WHERE ${predictions.batchId} = ${batchId} AND ${predictions.status} = 'batched')`,
        ),
      this.db
        .update(predictions)
        .set({ status: "skipped", skipReason })
        .where(and(eq(predictions.batchId, batchId), eq(predictions.status, "batched"))),
    ]);
  }

  async inFlightBatches(): Promise<string[]> {
    const rows = await this.db
      .select({ id: batches.batchId })
      .from(batches)
      .where(inArray(batches.status, ["built", "sent"]))
      .orderBy(batches.createdAt);
    return rows.map((r) => r.id);
  }

  async cyclesWithPending(): Promise<string[]> {
    const rows = await this.db
      .selectDistinct({ id: predictions.batchId })
      .from(predictions)
      .where(eq(predictions.status, "pending"))
      .orderBy(predictions.batchId);
    return rows.map((r) => r.id);
  }
}
