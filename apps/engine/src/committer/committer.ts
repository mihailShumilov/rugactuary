/**
 * Idempotent batch committer (BUILD_SPEC §9.3, protocol P1 §2).
 *
 * States: built → sent → confirmed (or failed). Membership of a batch is frozen when it is built;
 * the public JSONL is written to R2 before any Memo transaction is sent. Before any re-send the
 * previous signature is checked with getSignatureStatuses and is only abandoned once its blockhash
 * has expired (it can then never land). Records whose commit could not confirm within
 * s − t0 ≤ 3600 s are marked `skipped: commit_late` and are never committed.
 */
import {
  buildBatch,
  COMMIT_WINDOW_S,
  OutcomeRecord as OutcomeRecordSchema,
  type PredictionRecord,
  PredictionRecord as PredictionRecordSchema,
  predictionId,
  withinCommitWindow,
} from "@rug-actuary/core";
import { commitMemo, confirmatoryMemo, modelMemo, protocolMemo, type Signature } from "@rug-actuary/solana";
import {
  type BatchRow,
  CommitterConfigError,
  type CommitterDeps,
  ConcurrencyConflict,
  InvariantViolation,
  type PredictionRow,
} from "./ports";
import { redact } from "./redact";

/**
 * Safety margin for the 3600 s rule. A blockhash is valid for ~150 blocks (~60–90 s), so a tx sent
 * at `now` either lands well within `now + SEND_MARGIN_S` or expires and is re-checked.
 */
export const SEND_MARGIN_S = 300;
/** t0 may be at most this far in the future of the worker clock (clock skew). */
export const T0_FUTURE_TOLERANCE_S = 60;
export const MAX_SENDS_PER_RUN = 2;
/** A never-sent (`built`) batch that hits this many consecutive InvariantViolations is failed. */
export const MAX_INVARIANT_FAILURES = 3;
/** BUILD_SPEC §9.3 funding alert threshold: 0.01 SOL. */
export const LOW_BALANCE_LAMPORTS = 10_000_000n;

export const batchFileKey = (batchId: string) => `public/batches/${batchId}.jsonl`;
export const manifestKey = (batchId: string) => `public/batches/${batchId}.tx.json`;

export type CommitResult =
  | { state: "empty"; batchId: string; skipped: number }
  | {
      state: "confirmed";
      batchId: string;
      txSig: string;
      slot: number;
      blockTime: number;
      n: number;
      skipped: number;
    }
  | { state: "pending"; batchId: string; txSig: string | null; skipped: number }
  | { state: "failed"; batchId: string; error: string; skipped: number };

/** Latest time at which a batch whose earliest t0 is `minT0` may still be sent. */
export function sendDeadline(minT0: number): number {
  return minT0 + COMMIT_WINDOW_S - SEND_MARGIN_S;
}

function parseRow(row: PredictionRow, batchId: string): PredictionRecord {
  let json: unknown;
  try {
    json = JSON.parse(row.recordJcs);
  } catch {
    throw new InvariantViolation(`prediction ${row.id}: record_jcs is not JSON`);
  }
  const parsed = PredictionRecordSchema.safeParse(json);
  if (!parsed.success) throw new InvariantViolation(`prediction ${row.id}: record_jcs fails the schema`);
  const r = parsed.data;
  if (r.batch !== batchId || r.t0 !== row.t0 || r.pool !== row.poolAddress || r.offset_h !== row.offsetH)
    throw new InvariantViolation(`prediction ${row.id}: record does not match its row`);
  if (predictionId(r.batch, r.pool, r.h) !== row.id) throw new InvariantViolation(`prediction ${row.id}: id mismatch`);
  return r;
}

async function buildFromRows(rows: readonly PredictionRow[], batchId: string) {
  return buildBatch(rows.map((r) => parseRow(r, batchId)));
}

/** Seal the `pending` predictions of a cycle into a batch and commit it. Safe to call repeatedly. */
export async function commitPredictionBatch(deps: CommitterDeps, batchId: string): Promise<CommitResult> {
  const existing = await deps.store.getBatch(batchId);
  if (existing) {
    if (existing.kind !== "commit") throw new InvariantViolation(`${batchId} is a ${existing.kind} batch`);
    return advanceBatch(deps, existing);
  }
  const pending = await deps.store.pendingPredictions(batchId);
  if (pending.length === 0) return { state: "empty", batchId, skipped: 0 };

  const now = deps.now();
  const late = pending.filter((r) => now > sendDeadline(r.t0));
  const future = pending.filter((r) => r.t0 > now + T0_FUTURE_TOLERANCE_S);
  const ok = pending.filter((r) => !late.includes(r) && !future.includes(r));
  if (late.length) await deps.store.skipPredictions(late, "commit_late");
  if (future.length) await deps.store.skipPredictions(future, "invalid_t0");
  const skipped = late.length + future.length;
  if (skipped) deps.log("warn", "committer.skipped", { batchId, commit_late: late.length, invalid_t0: future.length });
  if (ok.length === 0) return { state: "empty", batchId, skipped };

  if (!deps.protocolHash) throw new CommitterConfigError("PROTOCOL_HASH is not set");
  // A malformed record is a predictor bug: skip it (never commit it) instead of blocking the cycle.
  const valid: PredictionRow[] = [];
  const invalid: PredictionRow[] = [];
  for (const r of ok) {
    try {
      parseRow(r, batchId);
      valid.push(r);
    } catch (e) {
      invalid.push(r);
      deps.log("error", "committer.invalid_record", {
        batchId,
        id: r.id,
        error: e instanceof Error ? e.message : null,
      });
    }
  }
  if (invalid.length) await deps.store.skipPredictions(invalid, "invalid_record");
  const skippedAll = skipped + invalid.length;
  if (valid.length === 0) return { state: "empty", batchId, skipped: skippedAll };
  const built = await buildFromRows(valid, batchId);
  const models = new Set(built.entries.map((e) => e.record.model));
  if (models.size !== 1) throw new InvariantViolation(`${batchId}: ${models.size} model hashes in one batch`);
  const modelHash = built.entries[0]?.record.model ?? "";
  const memo = commitMemo({ batchId, root: built.root, n: built.n, modelHash, protocolSha256: deps.protocolHash });

  // Freeze membership first (the insert is the lock: a concurrent run gets ConcurrencyConflict and
  // writes nothing). advanceBatch then writes the public file from the stored members before any send.
  const row: BatchRow = {
    batchId,
    kind: "commit",
    createdAt: now,
    n: built.n,
    merkleRoot: built.root,
    protocolHash: deps.protocolHash,
    modelHash,
    memo,
    txSig: null,
    slot: null,
    blockTime: null,
    publicUrl: deps.publicBaseUrl ? `${deps.publicBaseUrl}/${batchFileKey(batchId)}` : null,
    status: "built",
    lastValidBlockHeight: null,
    sentAt: null,
    error: null,
    failures: 0,
  };
  await deps.store.insertBuiltBatch(
    row,
    valid.map((r) => r.id),
  );
  deps.log("info", "committer.built", { batchId, n: built.n, root: built.root });
  const res = await advanceBatch(deps, row);
  return { ...res, skipped: res.skipped + skippedAll };
}

/** One-off `RA1|protocol|<sha256>|<model_hash>` memo (admin-triggered). Idempotent per protocol hash. */
export async function commitProtocol(
  deps: CommitterDeps,
  a: { protocolSha256: string; modelHash: string },
): Promise<CommitResult> {
  const batchId = protocolBatchId(a.protocolSha256);
  const memo = protocolMemo(a.protocolSha256, a.modelHash);
  const existing = await deps.store.getBatch(batchId);
  if (existing) {
    if (existing.memo !== memo) throw new InvariantViolation(`${batchId} exists with a different memo`);
    return advanceBatch(deps, existing);
  }
  const row: BatchRow = {
    batchId,
    kind: "protocol",
    createdAt: deps.now(),
    n: 0,
    merkleRoot: null,
    protocolHash: a.protocolSha256,
    modelHash: a.modelHash,
    memo,
    txSig: null,
    slot: null,
    blockTime: null,
    publicUrl: null,
    status: "built",
    lastValidBlockHeight: null,
    sentAt: null,
    error: null,
    failures: 0,
  };
  await deps.store.insertBuiltBatch(row, []);
  deps.log("info", "committer.built", { batchId, kind: "protocol" });
  return advanceBatch(deps, row);
}

/**
 * One-off `RA1|confirmatory|<sha256>|at=<analysis_at>` memo for the stored confirmatory result (protocol P1 §7),
 * admin-triggered. `resultSha256` = sha256 of JCS(result) (core `confirmatoryResultSha256`). Idempotent per analysis
 * time; a different hash for the same analysis time is refused.
 */
export async function commitConfirmatory(
  deps: CommitterDeps,
  a: { analysisAt: number; resultSha256: string },
): Promise<CommitResult> {
  const batchId = confirmatoryBatchId(a.analysisAt);
  const memo = confirmatoryMemo(a.resultSha256, a.analysisAt);
  const existing = await deps.store.getBatch(batchId);
  if (existing) {
    if (existing.memo !== memo) throw new InvariantViolation(`${batchId} exists with a different memo`);
    return advanceBatch(deps, existing);
  }
  const row: BatchRow = {
    batchId,
    kind: "confirmatory",
    createdAt: deps.now(),
    n: 0,
    merkleRoot: null,
    protocolHash: deps.protocolHash,
    modelHash: null,
    memo,
    txSig: null,
    slot: null,
    blockTime: null,
    publicUrl: null,
    status: "built",
    lastValidBlockHeight: null,
    sentAt: null,
    error: null,
    failures: 0,
  };
  await deps.store.insertBuiltBatch(row, []);
  deps.log("info", "committer.built", { batchId, kind: "confirmatory" });
  return advanceBatch(deps, row);
}

/**
 * One-off `RA1|model|<model_hash>|<prev_model_hash_12>` memo (BUILD_SPEC §9.2), admin-triggered after the §7
 * no-revert and active-hash guards (`modelCommitRefusal`). Idempotent per model hash; a different memo (other
 * predecessor) for the same hash is refused.
 */
export async function commitModel(
  deps: CommitterDeps,
  a: { modelHash: string; prevModelHash: string },
): Promise<CommitResult> {
  const batchId = modelBatchId(a.modelHash);
  const memo = modelMemo(a.modelHash, a.prevModelHash);
  const existing = await deps.store.getBatch(batchId);
  if (existing) {
    if (existing.memo !== memo) throw new InvariantViolation(`${batchId} exists with a different memo`);
    return advanceBatch(deps, existing);
  }
  if (!deps.protocolHash) throw new CommitterConfigError("PROTOCOL_HASH is not set");
  const row: BatchRow = {
    batchId,
    kind: "model",
    createdAt: deps.now(),
    n: 0,
    merkleRoot: null,
    protocolHash: deps.protocolHash,
    modelHash: a.modelHash,
    memo,
    txSig: null,
    slot: null,
    blockTime: null,
    publicUrl: null,
    status: "built",
    lastValidBlockHeight: null,
    sentAt: null,
    error: null,
    failures: 0,
  };
  await deps.store.insertBuiltBatch(row, []);
  deps.log("info", "committer.built", { batchId, kind: "model" });
  return advanceBatch(deps, row);
}

export function modelBatchId(modelHash: string): string {
  return `model-${modelHash.slice(0, 12)}`;
}

export function confirmatoryBatchId(analysisAt: number): string {
  return `confirmatory-${analysisAt}`;
}

export function protocolBatchId(protocolSha256: string): string {
  return `protocol-${protocolSha256.slice(0, 12)}`;
}

/** Drive a stored batch forward: check the previous signature, (re)send if safe, confirm. */
export async function advanceBatch(deps: CommitterDeps, batch: BatchRow): Promise<CommitResult> {
  const { store, chain, log } = deps;
  let row = batch;
  if (row.status === "confirmed") {
    await repairConfirmedFiles(deps, row);
    return confirmedResult(row);
  }
  if (row.status === "failed")
    return { state: "failed", batchId: row.batchId, error: row.error ?? "failed", skipped: 0 };

  const members = row.kind === "commit" ? await store.batchedPredictions(row.batchId) : [];
  if (row.status === "sent") {
    // Never re-send before knowing the previous signature can no longer land.
    if (!row.txSig || row.lastValidBlockHeight === null)
      throw new InvariantViolation(`${row.batchId}: sent without signature`);
    const st = await chain.status(row.txSig as Signature, BigInt(row.lastValidBlockHeight));
    if (st.state === "confirmed") return finalize(deps, row, members, Number(st.slot), st.blockTime);
    if (st.state === "pending") return { state: "pending", batchId: row.batchId, txSig: row.txSig, skipped: 0 };
    log("warn", "committer.resend_needed", { batchId: row.batchId, previous: st.state, txSig: row.txSig });
  }
  for (let sends = 0; ; sends++) {
    if (sends >= MAX_SENDS_PER_RUN) return { state: "pending", batchId: row.batchId, txSig: row.txSig, skipped: 0 };

    // Protocol rule s − t0 ≤ 3600: never send what could confirm too late.
    if (members.length > 0) {
      const minT0 = Math.min(...members.map((m) => m.t0));
      if (deps.now() > sendDeadline(minT0)) {
        await store.markFailed(row.batchId, "commit_late", "commit_late");
        log("error", "committer.commit_late", { batchId: row.batchId, n: members.length });
        return { state: "failed", batchId: row.batchId, error: "commit_late", skipped: members.length };
      }
      // Write / re-assert the public file before every send, from the frozen members.
      await writeBatchFile(deps, row, members);
    }
    if (row.kind === "resolve") await writeResolveFile(deps, row);

    await checkBalance(deps);
    const prepared = await chain.prepare(row.memo);
    const sentAt = deps.now();
    await store.markSent(
      row.batchId,
      { status: row.status, txSig: row.txSig },
      { txSig: prepared.signature, lastValidBlockHeight: Number(prepared.lastValidBlockHeight), sentAt },
    );
    row = {
      ...row,
      status: "sent",
      txSig: prepared.signature,
      lastValidBlockHeight: Number(prepared.lastValidBlockHeight),
      sentAt,
    };
    log("info", "committer.sending", {
      batchId: row.batchId,
      txSig: prepared.signature,
      cuLimit: prepared.computeUnitLimit,
      microLamports: Number(prepared.microLamports),
    });
    try {
      await chain.send(prepared);
    } catch (e) {
      // The tx may still have reached a leader; the status check on the next loop decides.
      log("warn", "committer.send_error", { batchId: row.batchId, error: e instanceof Error ? e.name : "unknown" });
    }
    const st = await chain.wait(prepared.signature, prepared.lastValidBlockHeight);
    if (st.state === "confirmed") return finalize(deps, row, members, Number(st.slot), st.blockTime);
    if (st.state === "pending") return { state: "pending", batchId: row.batchId, txSig: row.txSig, skipped: 0 };
    log("warn", "committer.not_landed", { batchId: row.batchId, state: st.state, txSig: row.txSig });
  }
}

/** Rebuild the batch from its frozen members, check the stored root, and (re)write the public JSONL. */
async function writeBatchFile(deps: CommitterDeps, row: BatchRow, members: readonly PredictionRow[]): Promise<void> {
  const built = await buildFromRows(members, row.batchId);
  if (built.root !== row.merkleRoot) throw new InvariantViolation(`${row.batchId}: root changed`);
  await deps.files.put(batchFileKey(row.batchId), built.jsonl, "application/x-ndjson; charset=utf-8");
}

/**
 * Resolve batches (written by the resolver): rebuild from the stored outcome records, check root and count
 * against the built row, and (re)write the public JSONL. No s − t0 deadline applies to outcomes.
 */
async function writeResolveFile(deps: CommitterDeps, row: BatchRow): Promise<void> {
  const rows = await deps.store.resolveOutcomes(row.batchId);
  const records = rows.map((r) => {
    if (r.recordJcs === null) throw new InvariantViolation(`${row.batchId}: outcome ${r.predictionId} has no record`);
    let json: unknown;
    try {
      json = JSON.parse(r.recordJcs);
    } catch {
      throw new InvariantViolation(`${row.batchId}: outcome ${r.predictionId} record is not JSON`);
    }
    const parsed = OutcomeRecordSchema.safeParse(json);
    if (!parsed.success || parsed.data.prediction_id !== r.predictionId)
      throw new InvariantViolation(`${row.batchId}: outcome ${r.predictionId} fails the schema`);
    return parsed.data;
  });
  if (records.length === 0) throw new InvariantViolation(`${row.batchId}: resolve batch without outcomes`);
  const built = await buildBatch(records);
  if (built.root !== row.merkleRoot || built.n !== row.n) throw new InvariantViolation(`${row.batchId}: root changed`);
  await deps.files.put(batchFileKey(row.batchId), built.jsonl, "application/x-ndjson; charset=utf-8");
}

async function checkBalance(deps: CommitterDeps): Promise<void> {
  try {
    const lamports = await deps.chain.balance();
    if (lamports < LOW_BALANCE_LAMPORTS)
      deps.log("warn", "committer.low_balance", { address: deps.chain.address, lamports: Number(lamports) });
  } catch (e) {
    deps.log("warn", "committer.balance_unavailable", { error: e instanceof Error ? e.name : "unknown" });
  }
}

async function finalize(
  deps: CommitterDeps,
  row: BatchRow,
  members: readonly PredictionRow[],
  slot: number,
  blockTime: number,
): Promise<CommitResult> {
  if (!row.txSig) throw new InvariantViolation(`${row.batchId}: confirmed without signature`);
  await deps.store.markConfirmed(row.batchId, row.txSig, { slot, blockTime });
  // Re-assert the committed bytes (guards against any overwrite since the send).
  if (members.length > 0) await writeBatchFile(deps, row, members);
  if (row.kind === "resolve") await writeResolveFile(deps, row);
  const violations = members.filter((m) => !withinCommitWindow(m.t0, blockTime)).length;
  if (violations > 0) {
    // Committed records are never removed (protocol P1 §2); the verifier reports them.
    deps.log("error", "committer.window_violated", { batchId: row.batchId, violations, blockTime });
  }
  await writeManifest(deps, row, slot, blockTime);
  deps.log("info", "committer.confirmed", { batchId: row.batchId, txSig: row.txSig, slot, blockTime });
  return confirmedResult({ ...row, status: "confirmed", slot, blockTime });
}

async function writeManifest(deps: CommitterDeps, row: BatchRow, slot: number, blockTime: number): Promise<void> {
  const manifest = {
    batch_id: row.batchId,
    kind: row.kind,
    memo: row.memo,
    merkle_root: row.merkleRoot,
    n: row.n,
    tx_sig: row.txSig,
    slot,
    block_time: blockTime,
    committer: deps.chain.address,
    public_url: row.publicUrl,
  };
  await deps.files.put(manifestKey(row.batchId), JSON.stringify(manifest), "application/json");
}

/**
 * A run that died between markConfirmed and the file writes leaves a confirmed batch without its public JSONL or
 * manifest. Re-create whatever is missing from the frozen members (the root is re-checked before any write).
 */
async function repairConfirmedFiles(deps: CommitterDeps, row: BatchRow): Promise<void> {
  if (row.kind !== "commit" && row.kind !== "resolve") return;
  if (!row.txSig || row.slot === null || row.blockTime === null) return;
  if (!(await deps.files.exists(batchFileKey(row.batchId)))) {
    if (row.kind === "commit") await writeBatchFile(deps, row, await deps.store.batchedPredictions(row.batchId));
    else await writeResolveFile(deps, row);
    deps.log("warn", "committer.repaired_batch_file", { batchId: row.batchId });
  }
  if (!(await deps.files.exists(manifestKey(row.batchId)))) {
    await writeManifest(deps, row, row.slot, row.blockTime);
    deps.log("warn", "committer.repaired_manifest", { batchId: row.batchId });
  }
}

function confirmedResult(row: BatchRow): CommitResult {
  if (!row.txSig || row.slot === null || row.blockTime === null)
    throw new InvariantViolation(`${row.batchId}: confirmed row is incomplete`);
  return {
    state: "confirmed",
    batchId: row.batchId,
    txSig: row.txSig,
    slot: row.slot,
    blockTime: row.blockTime,
    n: row.n,
    skipped: 0,
  };
}

/**
 * Cron entry: first drive in-flight batches, then seal cycles that still have pending predictions.
 * Every batch is isolated: an error is logged, reported as `failed` for this run, and the loop goes on.
 * A never-sent batch with MAX_INVARIANT_FAILURES consecutive InvariantViolations is marked failed.
 */
export async function runCommitter(deps: CommitterDeps): Promise<CommitResult[]> {
  const results: CommitResult[] = [];
  const guarded = async (batchId: string, f: () => Promise<CommitResult>) => {
    try {
      results.push(await f());
    } catch (e) {
      results.push(await onBatchError(deps, batchId, e));
    }
  };
  for (const id of await deps.store.inFlightBatches()) {
    await guarded(id, async () => {
      const row = await deps.store.getBatch(id);
      if (!row) throw new InvariantViolation(`${id}: in-flight batch disappeared`);
      return advanceBatch(deps, row);
    });
  }
  for (const id of await deps.store.cyclesWithPending()) {
    await guarded(id, async () => {
      if (await deps.store.getBatch(id)) {
        // A batch with this id already exists: late arrivals can never join it.
        const rows = await deps.store.pendingPredictions(id);
        if (rows.length) await deps.store.skipPredictions(rows, "batch_sealed");
        deps.log("warn", "committer.stragglers_skipped", { batchId: id, n: rows.length });
        return { state: "empty", batchId: id, skipped: rows.length };
      }
      return commitPredictionBatch(deps, id);
    });
  }
  return results;
}

async function onBatchError(deps: CommitterDeps, batchId: string, e: unknown): Promise<CommitResult> {
  if (e instanceof ConcurrencyConflict) {
    // Another run owns this batch right now: not an error, and never counted towards failing it.
    deps.log("info", "committer.lost_race", { batchId });
    return { state: "pending", batchId, txSig: null, skipped: 0 };
  }
  const name = e instanceof Error ? e.name : "Error";
  const message = e instanceof Error ? e.message : "unknown error";
  deps.log("error", "committer.batch_error", { batchId, error: name, message });
  try {
    const row = await deps.store.getBatch(batchId);
    if (row) {
      const failures = await deps.store.recordFailure(batchId, redact(`${name}: ${message}`));
      // Only a batch that was never sent can be failed safely: a sent tx may still land.
      if (e instanceof InvariantViolation && row.status === "built" && failures >= MAX_INVARIANT_FAILURES) {
        await deps.store.markFailed(batchId, redact(`${name}: ${message}`), "commit_error");
        deps.log("error", "committer.batch_failed", { batchId, failures });
      }
    }
  } catch (inner) {
    deps.log("error", "committer.error_bookkeeping_failed", {
      batchId,
      error: inner instanceof Error ? inner.name : "unknown",
    });
  }
  return { state: "failed", batchId, error: name, skipped: 0 };
}
