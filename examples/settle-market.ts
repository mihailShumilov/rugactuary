/**
 * Settle Rug Actuary survival-market questions without trusting Rug Actuary.
 *
 * A prediction market (or perp funding leg) listing "is pool X dead at hour h?" reads the public feed
 * GET /api/markets, quotes around the committed `p_death`, and settles each question from its outcome record.
 * Before paying out it must check that both records are the ones committed on Solana:
 *   - commit side: the prediction record (with p_death) has a Merkle proof against the root in its
 *     `RA1|commit` memo, and that memo landed inside the commit window, before the label window ended;
 *   - resolve side: the resolve batch JSONL rebuilds to the root in its `RA1|resolve` memo and contains
 *     the outcome record for the question.
 * Both memos must be paid by the pinned committer address. The side comes from the verified record only:
 * died true → YES, died false → NO, unresolvable → VOID. Exit code 1 if any question fails verification.
 *
 *   pnpm settle:example [--base-url https://rugactuary.com] [--limit 5] [--id <prediction id>]
 *                       [--rpc <public RPC url>] [--committer <address>]
 */
import { parseArgs } from "node:util";
import {
  type BuiltBatch,
  buildBatch,
  type CommitRecord,
  canonicalBytes,
  leafHash,
  MarketQuestion,
  ProofResponse,
  parseBatchJsonl,
  predictionId,
  verifyProof,
  windowEnd,
  withinCommitWindow,
} from "@rug-actuary/core";
import { createReadRpc, fetchMemoTransaction, parseMemo, type ReadRpc, type Signature } from "@rug-actuary/solana";
import { DEFAULT_RPC, fetchBytes } from "@rug-actuary/verifier/program";
import { sanitize } from "@rug-actuary/verifier/verify";
import { z } from "zod";
import { settle } from "./settle";

/** Rug Actuary's public committer (fee payer of every RA1 memo). Pin it; never take it from the feed. */
const COMMITTER = "Bbjw92wJBskZK3obt5FyELXvGa9uiWwiSoj8Jfi2ytMN";

class SettleError extends Error {
  override name = "SettleError";
}
const fail = (msg: string): never => {
  throw new SettleError(msg);
};

const { values: args } = parseArgs({
  options: {
    "base-url": { type: "string", default: "https://rugactuary.com" },
    limit: { type: "string", default: "5" },
    id: { type: "string" },
    rpc: { type: "string", default: DEFAULT_RPC },
    committer: { type: "string", default: COMMITTER },
  },
});
const base = new URL(args["base-url"]);
const rpc: ReadRpc = createReadRpc(args.rpc);

/** GET a same-origin path from the feed (server-provided paths must not redirect us elsewhere). */
async function get(path: string): Promise<Uint8Array> {
  const url = new URL(path, base);
  if (url.origin !== base.origin) fail(`refusing cross-origin URL ${url.href}`);
  return (await fetchBytes(url.href)) ?? fail(`not found: ${url.href}`);
}
const getJson = async (path: string): Promise<unknown> => JSON.parse(new TextDecoder().decode(await get(path)));

// Tolerant of extra fields so the example keeps working as the feed grows.
const Question = MarketQuestion.pick({ id: true, p_death: true, commit: true, outcome: true }).loose();
type Question = z.infer<typeof Question>;
const Feed = z.object({ questions: z.array(Question), next_cursor: z.string().nullable() });

/** Root and block time of the RA1 memo of `kind` for `batchId` in tx `sig` (cached: questions share batches). */
const txs = new Map<string, ReturnType<typeof fetchMemoTransaction>>();
async function memoRoot(sig: string | null, kind: "commit" | "resolve", batchId: string) {
  if (sig === null) return fail(`${kind} tx not confirmed yet`);
  if (!txs.has(sig)) txs.set(sig, fetchMemoTransaction(rpc, sig as Signature, { expectedFeePayer: args.committer }));
  const tx = await (txs.get(sig) ?? fail("unreachable"));
  if (!tx.succeeded) fail(`${kind} tx ${sig} failed on-chain`);
  if (tx.blockTime === null) fail(`${kind} tx ${sig} has no block time`);
  for (const m of tx.memos.map(parseMemo)) {
    if (m?.kind === kind && m.batchId === batchId) return { root: m.root, blockTime: tx.blockTime ?? 0 };
  }
  return fail(`no RA1|${kind}|${batchId} memo in ${sig}`);
}

const batches = new Map<string, Promise<BuiltBatch<CommitRecord>>>();
function resolveBatch(path: string): Promise<BuiltBatch<CommitRecord>> {
  if (!batches.has(path))
    batches.set(
      path,
      get(path).then((b) => buildBatch(parseBatchJsonl(b))),
    );
  return batches.get(path) ?? fail("unreachable");
}

async function verifyAndSettle(q: Question) {
  // Commit side: the committed prediction record proves p_death predates the outcome.
  const proof = ProofResponse.parse(await getJson(q.commit.proof_url));
  const rec = proof.record;
  if (predictionId(rec.batch, rec.pool, rec.h) !== q.id) fail("proof is for a different prediction");
  if (rec.p_death !== q.p_death) fail(`feed p_death ${q.p_death} != committed ${rec.p_death}`);
  const commit = await memoRoot(q.commit.tx_sig, "commit", rec.batch);
  if (!(await verifyProof(await leafHash(canonicalBytes(rec)), proof.proof, commit.root)))
    fail(`commit proof does not reach on-chain root ${commit.root}`);
  if (!withinCommitWindow(rec.t0, commit.blockTime)) fail(`commit block_time ${commit.blockTime} outside window`);
  const end = windowEnd(rec.t0, rec.h);
  if (commit.blockTime >= end) fail(`commit block_time ${commit.blockTime} >= resolve window end ${end}`);

  // Resolve side: rebuild the whole resolve batch root and find this question's outcome record.
  const o = q.outcome ?? fail("question is not resolved");
  const built = await resolveBatch(o.records_url);
  const resolve = await memoRoot(o.tx_sig, "resolve", o.resolve_batch_id);
  if (built.root !== resolve.root) fail(`resolve root ${built.root} != on-chain ${resolve.root}`);
  const out = built.entries.find((e) => e.id === q.id)?.record;
  if (out?.kind !== "outcome") return fail("outcome record not in resolve batch");
  if (out.status !== o.status) fail(`feed status ${o.status} != committed ${out.status}`);
  if (resolve.blockTime <= commit.blockTime) fail("resolve memo is not after the commit memo");
  return { p: rec.p_death, side: settle(out), reason: out.death_reason ?? "-" };
}

async function loadQuestions(): Promise<Question[]> {
  const limit = Math.min(200, Math.max(1, Number(args.limit) || 5));
  const found: Question[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 50; page++) {
    const qs = new URLSearchParams({ state: "resolved", limit: String(args.id ? 200 : limit) });
    if (cursor) qs.set("cursor", cursor);
    const feed = Feed.parse(await getJson(`/api/markets?${qs}`));
    found.push(...feed.questions.filter((q) => !args.id || q.id === args.id));
    cursor = feed.next_cursor;
    if (!args.id || found.length > 0 || cursor === null) break;
  }
  return found.slice(0, limit);
}

const questions = await loadQuestions();
if (questions.length === 0) {
  console.error(sanitize(args.id ? `question ${args.id} not found among resolved questions` : "no resolved questions"));
  process.exit(2);
}
let failed = 0;
for (const q of questions) {
  try {
    const s = await verifyAndSettle(q);
    console.log(sanitize(`${q.id}  p_death=${s.p}  ${s.side.padEnd(4)}  death_reason=${s.reason}  verified`));
  } catch (e) {
    failed++;
    const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    console.log(sanitize(`${q.id}  p_death=${q.p_death}  -     FAILED  ${msg}`));
  }
}
console.log(`${questions.length - failed}/${questions.length} verified against Solana (committer ${args.committer})`);
process.exitCode = failed > 0 ? 1 : 0;
