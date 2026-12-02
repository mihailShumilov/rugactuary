/**
 * Verification logic (BUILD_SPEC §9.4). Trust nothing served by Rug Actuary: the public JSONL is
 * re-hashed locally and compared with the Memo read from the chain through a user-chosen RPC.
 * The manifest (`<id>.tx.json`) is only a hint for locating the signature; every field that matters
 * is re-read on-chain.
 */
import {
  BatchId,
  buildBatch,
  COMMIT_WINDOW_S,
  type CommitRecord,
  commitBatchesHash,
  formatBrier,
  fromHex,
  type OutcomeRecord,
  type PredictionRecord,
  parseBatchJsonl,
  parsePredictionId,
  predictionId,
  resolveBatchBrier,
  verifyProof,
  withinCommitWindow,
} from "@rug-actuary/core";
import {
  ForeignTransaction,
  fetchMemoTransaction,
  type MemoTransaction,
  type ParsedMemo,
  parseMemo,
  type ReadRpc,
  type Signature,
} from "@rug-actuary/solana";
import { z } from "zod";

export class VerifierError extends Error {
  override name = "VerifierError";
}

export type VerifierDeps = {
  rpc: ReadRpc;
  /** GET a URL; null on 404. */
  fetchBytes: (url: string) => Promise<Uint8Array | null>;
  baseUrl: string | null;
};

/** `skipped`: the check could not run with the given options; it does not count as a pass in output. */
export type Check = { name: string; ok: boolean; detail?: string; skipped?: true };
export type Report = {
  ok: boolean;
  command: "batch" | "proof" | "outcomes";
  subject: string;
  checks: Check[];
  data: Record<string, unknown>;
};

export type TxOptions = {
  sig?: string;
  committer?: string;
  /** First 12 hex chars of protocol hashes committed on-chain (`RA1|protocol|…` memos of the committer). */
  protocol12s?: readonly string[];
};

const Manifest = z.object({ batch_id: z.string(), tx_sig: z.string().min(64).max(100) });

function baseUrl(deps: VerifierDeps): string {
  if (!deps.baseUrl) throw new VerifierError("--base-url (Rug Actuary PUBLIC_BASE_URL) is required");
  return deps.baseUrl.replace(/\/+$/, "");
}

/** Batch ids are restricted to [A-Za-z0-9._:-] (core BatchId), so they are safe in a URL path as-is. */
function safeId(id: string): string {
  if (!BatchId.safeParse(id).success) throw new VerifierError(`invalid batch id: ${id}`);
  return id;
}

export function batchUrl(base: string, id: string): string {
  return `${base}/public/batches/${safeId(id)}.jsonl`;
}

async function loadRecords(deps: VerifierDeps, id: string): Promise<{ url: string; records: CommitRecord[] }> {
  const url = batchUrl(baseUrl(deps), id);
  const bytes = await deps.fetchBytes(url);
  if (bytes === null) throw new VerifierError(`batch file not found: ${url}`);
  return { url, records: parseBatchJsonl(bytes) };
}

async function locateSignature(deps: VerifierDeps, id: string, sig: string | undefined): Promise<Signature> {
  if (sig) return sig as Signature;
  const url = `${baseUrl(deps)}/public/batches/${safeId(id)}.tx.json`;
  const bytes = await deps.fetchBytes(url);
  if (bytes === null) throw new VerifierError(`no --sig given and no manifest at ${url}`);
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new VerifierError(`manifest is not JSON: ${url}`);
  }
  const m = Manifest.safeParse(json);
  if (!m.success || m.data.batch_id !== id) throw new VerifierError(`invalid manifest: ${url}`);
  return m.data.tx_sig as Signature;
}

function findMemo<K extends ParsedMemo["kind"]>(
  tx: MemoTransaction,
  kind: K,
  batchId: string | null,
): Extract<ParsedMemo, { kind: K }> | null {
  for (const raw of tx.memos) {
    const m = parseMemo(raw);
    if (m?.kind !== kind) continue;
    if (batchId !== null && "batchId" in m && m.batchId !== batchId) continue;
    return m as Extract<ParsedMemo, { kind: K }>;
  }
  return null;
}

const notChecked = (name: string, how: string): Check => ({
  name,
  ok: true,
  skipped: true,
  detail: `not checked (${how})`,
});

function txChecks(tx: MemoTransaction, committer: string | undefined): Check[] {
  return [
    { name: "tx_succeeded", ok: tx.succeeded },
    committer
      ? { name: "fee_payer_is_committer", ok: tx.feePayer === committer, detail: tx.feePayer }
      : notChecked("fee_payer_is_committer", "pass --committer"),
  ];
}

/** Read an on-chain `RA1|protocol|…` memo; returns the protocol sha256. */
export async function loadProtocolMemo(deps: VerifierDeps, sig: string, committer?: string): Promise<string> {
  const tx = await fetchMemoTransaction(deps.rpc, sig as Signature, committer ? { expectedFeePayer: committer } : {});
  const m = findMemo(tx, "protocol", null);
  if (!tx.succeeded || m === null) throw new VerifierError(`${sig} is not a successful RA1 protocol memo`);
  return m.protocolSha256;
}

const finish = (command: Report["command"], subject: string, checks: Check[], data: Report["data"]): Report => ({
  ok: checks.every((c) => c.ok),
  command,
  subject,
  checks,
  data,
});

/** `verify batch <id>`: recompute root from public JSONL, compare with the on-chain commit memo, check windows. */
export async function verifyBatch(deps: VerifierDeps, batchId: string, opts: TxOptions = {}): Promise<Report> {
  const { url, records } = await loadRecords(deps, batchId);
  const preds = records.filter((r): r is PredictionRecord => r.kind === "prediction");
  const checks: Check[] = [
    {
      name: "records_are_predictions_of_batch",
      ok: preds.length === records.length && preds.every((r) => r.batch === batchId),
    },
  ];
  const built = await buildBatch(records);
  const sig = await locateSignature(deps, batchId, opts.sig);
  const tx = await fetchMemoTransaction(deps.rpc, sig);
  checks.push(...txChecks(tx, opts.committer));
  const memo = findMemo(tx, "commit", batchId);
  checks.push({ name: "commit_memo_present", ok: memo !== null });
  const models = [...new Set(preds.map((r) => r.model))];
  if (memo) {
    checks.push({ name: "root_matches_memo", ok: memo.root === built.root, detail: `${built.root} vs ${memo.root}` });
    checks.push({ name: "n_matches_memo", ok: memo.n === built.n, detail: `${built.n} vs ${memo.n}` });
    checks.push({
      name: "model_matches_memo",
      ok: models.length === 1 && models[0]?.slice(0, 12) === memo.model12,
      detail: models.map((m) => m.slice(0, 12)).join(","),
    });
    checks.push(
      opts.protocol12s && opts.protocol12s.length > 0
        ? {
            name: "protocol_matches_onchain_protocol_memo",
            ok: opts.protocol12s.includes(memo.protocol12),
            detail: memo.protocol12,
          }
        : notChecked("protocol_matches_onchain_protocol_memo", "pass --protocol-sig or use `all`"),
    );
  }
  const bt = tx.blockTime;
  const violations = bt === null ? preds.length : preds.filter((r) => !withinCommitWindow(r.t0, bt)).length;
  checks.push({
    name: "commit_window",
    ok: bt !== null && violations === 0,
    detail: bt === null ? "block_time unavailable" : `t0 <= ${bt} <= t0 + ${COMMIT_WINDOW_S} violated by ${violations}`,
  });
  return finish("batch", batchId, checks, {
    url,
    n: built.n,
    root: built.root,
    tx_sig: sig,
    slot: Number(tx.slot),
    block_time: bt,
    memo: tx.memos.find((m) => m.startsWith(`RA1|commit|${batchId}|`)) ?? null,
    protocol12: memo?.protocol12 ?? null,
    window_violations: violations,
  });
}

/** `verify proof <batch> <pool> <h>`: inclusion proof of one record against the on-chain root. */
export async function verifyInclusion(
  deps: VerifierDeps,
  batchId: string,
  pool: string,
  h: number,
  opts: TxOptions = {},
): Promise<Report> {
  const id = `${batchId}:${pool}:${h}`;
  const { records } = await loadRecords(deps, batchId);
  const built = await buildBatch(records);
  const entry = built.entries.find((e) => e.id === id);
  const checks: Check[] = [{ name: "record_in_batch_file", ok: entry !== undefined }];
  const proof = entry ? (built.proofs.get(id) ?? []) : [];
  if (entry) {
    checks.push({ name: "proof_verifies", ok: await verifyProof(fromHex(entry.leafHash), proof, built.root) });
  }
  const tx = await fetchMemoTransaction(deps.rpc, await locateSignature(deps, batchId, opts.sig));
  checks.push(...txChecks(tx, opts.committer));
  const memo = findMemo(tx, "commit", batchId);
  checks.push({ name: "root_matches_memo", ok: memo?.root === built.root, detail: memo?.root ?? "no commit memo" });
  if (entry?.record.kind === "prediction" && tx.blockTime !== null) {
    checks.push({ name: "commit_window", ok: withinCommitWindow(entry.record.t0, tx.blockTime) });
  }
  return finish("proof", id, checks, {
    record: entry?.record ?? null,
    leaf_hash: entry?.leafHash ?? null,
    index: entry?.index ?? null,
    proof,
    root: built.root,
    tx_sig: tx.signature,
    block_time: tx.blockTime,
  });
}

/** `verify outcomes <resolve_batch_id>`: outcomes root + Brier from committed p_death + `for=` hash. */
export async function verifyOutcomes(
  deps: VerifierDeps,
  resolveBatchId: string,
  opts: TxOptions & { deep?: boolean } = {},
): Promise<Report> {
  const { url, records } = await loadRecords(deps, resolveBatchId);
  const outcomes = records.filter((r): r is OutcomeRecord => r.kind === "outcome");
  const checks: Check[] = [{ name: "records_are_outcomes", ok: outcomes.length === records.length }];
  const built = await buildBatch(records);

  const commitIds = [...new Set(outcomes.map((o) => parsePredictionId(o.prediction_id).batch))];
  const pDeath = new Map<string, number>();
  const heads = new Map<string, number>();
  const deepFailures: string[] = [];
  for (const cid of commitIds) {
    const { records: preds } = await loadRecords(deps, cid);
    for (const p of preds) {
      if (p.kind !== "prediction") continue;
      const pid = predictionId(p.batch, p.pool, p.h);
      pDeath.set(pid, p.p_death);
      heads.set(pid, p.h);
    }
    if (opts.deep) {
      const r = await verifyBatch(deps, cid, {
        ...(opts.committer ? { committer: opts.committer } : {}),
        ...(opts.protocol12s ? { protocol12s: opts.protocol12s } : {}),
      });
      if (!r.ok) deepFailures.push(cid);
    }
  }
  const missing = outcomes.filter((o) => heads.get(o.prediction_id) !== o.h).map((o) => o.prediction_id);
  checks.push({
    name: "every_outcome_has_committed_prediction",
    ok: missing.length === 0,
    detail: missing.slice(0, 5).join(", "),
  });

  const tx = await fetchMemoTransaction(deps.rpc, await locateSignature(deps, resolveBatchId, opts.sig));
  checks.push(...txChecks(tx, opts.committer));
  const memo = findMemo(tx, "resolve", resolveBatchId);
  checks.push({ name: "resolve_memo_present", ok: memo !== null });
  let brier = Number.NaN;
  let scored = 0;
  if (missing.length === 0) ({ brier, scored } = resolveBatchBrier(outcomes, pDeath));
  const forHash = await commitBatchesHash(commitIds);
  if (memo) {
    checks.push({ name: "root_matches_memo", ok: memo.root === built.root, detail: `${built.root} vs ${memo.root}` });
    checks.push({ name: "n_matches_memo", ok: memo.n === built.n, detail: `${built.n} vs ${memo.n}` });
    checks.push({
      name: "brier_matches_memo",
      ok: missing.length === 0 && formatBrier(brier) === memo.brier,
      detail: `${formatBrier(brier)} vs ${memo.brier}`,
    });
    checks.push({ name: "for_matches_memo", ok: forHash.slice(0, 12) === memo.for12, detail: forHash.slice(0, 12) });
  }
  if (opts.deep)
    checks.push({ name: "commit_batches_verify", ok: deepFailures.length === 0, detail: deepFailures.join(", ") });
  return finish("outcomes", resolveBatchId, checks, {
    url,
    n: built.n,
    root: built.root,
    head_h: outcomes[0]?.h ?? null,
    brier: Number.isFinite(brier) ? brier : null,
    scored,
    unresolvable: outcomes.filter((o) => o.status === "unresolvable").length,
    commit_batches: commitIds,
    tx_sig: tx.signature,
    block_time: tx.blockTime,
  });
}

/** Human-readable report lines. */
/** Remove terminal control characters (memos and files are attacker-controlled input). */
export function sanitize(s: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
  return s.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "?");
}

export function formatReport(r: Report): string[] {
  const lines = [`${r.ok ? "OK  " : "FAIL"} ${r.command} ${r.subject}`];
  for (const c of r.checks) {
    const mark = c.skipped ? "skip" : c.ok ? "pass" : "FAIL";
    lines.push(`  ${mark}  ${c.name}${c.detail ? `  (${c.detail})` : ""}`);
  }
  for (const [k, v] of Object.entries(r.data)) {
    if (k === "proof" || k === "record") continue;
    lines.push(`  ${k}: ${typeof v === "object" && v !== null ? JSON.stringify(v) : String(v)}`);
  }
  return lines.map(sanitize);
}

export type AllResult = {
  reports: Report[];
  /** Memo txs that mention the committer but were paid by someone else (ignored; anyone can do this). */
  foreign: number;
  /** Signatures that could not be fetched or decoded (shown, not failed: they may be spam). */
  unreadable: string[];
  protocols: string[];
};

/**
 * `verify all --since <date> --committer <address>`: walk the committer's signatures (newest first)
 * back to `since`. Only transactions whose fee payer is the committer are verified (anyone can
 * reference the committer address in a memo tx). The cap counts committer-paid txs only; a separate
 * hard cap bounds the total scan.
 */
export async function verifyAll(
  deps: VerifierDeps,
  opts: { committer: string; since: number; maxOwn?: number; maxScanned?: number; protocol12s?: readonly string[] },
): Promise<AllResult> {
  const own: { sig: Signature; memos: ParsedMemo[] }[] = [];
  const unreadable: string[] = [];
  let foreign = 0;
  let scanned = 0;
  let before: Signature | undefined;
  const maxOwn = opts.maxOwn ?? 5_000;
  const maxScanned = opts.maxScanned ?? 50_000;
  scan: for (;;) {
    const page = await deps.rpc
      .getSignaturesForAddress(opts.committer as Parameters<ReadRpc["getSignaturesForAddress"]>[0], {
        limit: 1000,
        commitment: "confirmed",
        ...(before ? { before } : {}),
      })
      .send();
    if (page.length === 0) break;
    for (const s of page) {
      if (++scanned > maxScanned || own.length >= maxOwn) break scan;
      if (s.blockTime !== null && Number(s.blockTime) < opts.since) break scan;
      if (s.err !== null || s.memo === null) continue;
      try {
        const tx = await fetchMemoTransaction(deps.rpc, s.signature, { expectedFeePayer: opts.committer });
        own.push({ sig: s.signature, memos: tx.memos.flatMap((m) => parseMemo(m) ?? []) });
      } catch (e) {
        if (e instanceof ForeignTransaction) foreign++;
        else unreadable.push(s.signature);
      }
    }
    before = page.at(-1)?.signature;
  }

  const protocols = own.flatMap((t) => t.memos.flatMap((m) => (m.kind === "protocol" ? [m.protocolSha256] : [])));
  const protocol12s = [...(opts.protocol12s ?? []), ...protocols.map((p) => p.slice(0, 12))];
  const reports: Report[] = [];
  for (const t of own) {
    const o = { sig: t.sig, committer: opts.committer, protocol12s };
    for (const m of t.memos) {
      if (m.kind === "commit") reports.push(await safe("batch", m.batchId, () => verifyBatch(deps, m.batchId, o)));
      if (m.kind === "resolve")
        reports.push(await safe("outcomes", m.batchId, () => verifyOutcomes(deps, m.batchId, o)));
    }
  }
  return { reports, foreign, unreadable, protocols };
}

async function safe(command: Report["command"], subject: string, f: () => Promise<Report>): Promise<Report> {
  try {
    return await f();
  } catch (e) {
    const detail = e instanceof Error ? `${e.name}: ${e.message}` : "unknown error";
    return finish(command, subject, [{ name: "verification_ran", ok: false, detail }], {});
  }
}
