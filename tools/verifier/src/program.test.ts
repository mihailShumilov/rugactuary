import {
  buildBatch,
  buildOutcomeRecord,
  buildPredictionRecords,
  canonicalize,
  commitBatchesHash,
  type DecisionPointInput,
  formatBrier,
  type OutcomeRecord,
  type PredictionRecord,
  predictionId,
  resolveBatchBrier,
} from "@rug-actuary/core";
import { buildMemoMessage, commitMemo, resolveMemo, signMemoMessage } from "@rug-actuary/solana";
import {
  type Blockhash,
  createSolanaRpcFromTransport,
  generateKeyPairSigner,
  getBase58Decoder,
  type RpcTransport,
} from "@solana/kit";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildProgram, DownloadTooLarge, fetchBytes, MAX_DOWNLOAD_BYTES } from "./program";
import { sanitize, type VerifierDeps } from "./verify";

const BASE = "https://ra.example";
const T0 = 1_796_292_900;
const MODEL = "c".repeat(64);
const PROTOCOL = "e".repeat(64);
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const pool = (i: number) => `P${B58[i]}${"1".repeat(42)}`;
const BLOCKHASH = getBase58Decoder().decode(new Uint8Array(32).fill(3)) as Blockhash;
const enc = (s: string) => new TextEncoder().encode(s);

let signer: Awaited<ReturnType<typeof generateKeyPairSigner>>;
let spammer: Awaited<ReturnType<typeof generateKeyPairSigner>>;
beforeAll(async () => {
  signer = await generateKeyPairSigner();
  spammer = await generateKeyPairSigner();
});
afterEach(() => {
  process.exitCode = 0;
});

const dp = (batch: string, i: number): DecisionPointInput => ({
  batch,
  pool: pool(i),
  mint: `M${"1".repeat(42)}`,
  dex: "pumpswap",
  quote: "SOL",
  t0: T0,
  offsetH: 6,
  model: MODEL,
  fv: "F1",
  lv: "L1",
  featuresSha256: "d".repeat(64),
  gtScoreT0: null,
  priceT0: 0.0000123,
  reserveT0: 30000,
});
const preds = (batch: string, p = [0.2, 0.7]) =>
  p.flatMap((pd, i) =>
    buildPredictionRecords(dp(batch, i + 1), {
      24: { pDeath: pd, pA: 0.3, pB: null, lgd: 0.9, elFrac: 0.5 },
      72: { pDeath: pd, pA: 0.3, pB: null, lgd: 0.9, elFrac: 0.5 },
      168: { pDeath: pd, pA: 0.3, pB: null, lgd: 0.9, elFrac: 0.5 },
    }),
  );

/** A fake world: public files + signed memo transactions served by a mocked RPC transport. */
class World {
  files = new Map<string, Uint8Array>();
  txs = new Map<string, { wire: string; blockTime: number }>();
  serve(id: string, jsonl: Uint8Array) {
    this.files.set(`${BASE}/public/batches/${id}.jsonl`, jsonl);
  }
  async commit(memo: string, blockTime: number, manifestFor?: string, payer = signer): Promise<string> {
    const s = await signMemoMessage(
      buildMemoMessage({
        feePayer: payer,
        memo,
        lifetime: { blockhash: BLOCKHASH, lastValidBlockHeight: 10n },
        computeUnitLimit: 20_000,
        microLamports: 1_000n,
      }),
    );
    this.txs.set(s.signature, { wire: s.wire, blockTime });
    if (manifestFor)
      this.files.set(
        `${BASE}/public/batches/${manifestFor}.tx.json`,
        enc(JSON.stringify({ batch_id: manifestFor, tx_sig: s.signature })),
      );
    return s.signature;
  }
  deps(): VerifierDeps {
    const transport = (async ({ payload }: { payload: unknown }) => {
      const { id, method, params } = payload as { id: string; method: string; params: unknown[] };
      if (method === "getSignaturesForAddress") {
        const before = (params[1] as { before?: string } | undefined)?.before;
        const all = [...this.txs.entries()].reverse().map(([signature, t]) => ({
          signature,
          slot: 99,
          blockTime: t.blockTime,
          err: null,
          memo: "[x] RA1",
          confirmationStatus: "finalized",
        }));
        return { jsonrpc: "2.0", id, result: before ? [] : all };
      }
      if (method !== "getTransaction") throw new Error(`unexpected ${method}`);
      const tx = this.txs.get(params[0] as string);
      const result = tx
        ? {
            slot: 99,
            blockTime: tx.blockTime,
            meta: { err: null, fee: 5000, logMessages: [], preBalances: [], postBalances: [] },
            transaction: [tx.wire, "base64"],
            version: 0,
          }
        : null;
      return { jsonrpc: "2.0", id, result };
    }) as RpcTransport;
    return {
      rpc: createSolanaRpcFromTransport(transport),
      fetchBytes: async (url) => this.files.get(url) ?? null,
      baseUrl: BASE,
    };
  }
  async run(args: string[]) {
    const lines: string[] = [];
    await buildProgram({ out: (l) => lines.push(l), makeDeps: () => this.deps() }).parseAsync([
      "node",
      "cli",
      "--json",
      ...args,
    ]);
    return { json: JSON.parse(lines[0] ?? "null"), code: process.exitCode };
  }
}

async function committedBatch(w: World, id: string, recs: PredictionRecord[], blockTime = T0 + 120) {
  const b = await buildBatch(recs);
  w.serve(id, b.jsonl);
  const sig = await w.commit(
    commitMemo({ batchId: id, root: b.root, n: b.n, modelHash: MODEL, protocolSha256: PROTOCOL }),
    blockTime,
    id,
  );
  return { b, sig };
}

describe("verifier CLI", () => {
  it("exposes the four commands from BUILD_SPEC §9.4", () => {
    expect(buildProgram().commands.map((c) => c.name())).toEqual(["batch", "proof", "outcomes", "all"]);
  });

  it("batch: verifies root, n, model, fee payer and the commit window (signature from manifest)", async () => {
    const w = new World();
    const id = "c-2026-12-03T10:15Z";
    const { b, sig } = await committedBatch(w, id, preds(id));
    const { json, code } = await w.run(["--committer", signer.address, "batch", id]);
    expect(json).toMatchObject({ ok: true, data: { root: b.root, n: 6, tx_sig: sig, window_violations: 0 } });
    expect(code).toBe(0);
  });

  it("batch: a tampered public file fails root_matches_memo", async () => {
    const w = new World();
    const id = "c-tamper";
    const recs = preds(id);
    await committedBatch(w, id, recs);
    const tampered = recs.map((r, i) => (i === 0 ? { ...r, p_death: 0.5 } : r));
    w.serve(id, (await buildBatch(tampered)).jsonl);
    const { json, code } = await w.run(["batch", id]);
    expect(json.ok).toBe(false);
    expect(json.checks.find((c: { name: string }) => c.name === "root_matches_memo").ok).toBe(false);
    expect(code).toBe(1);
  });

  it("batch: block_time beyond t0 + 3600 fails commit_window; wrong committer fails", async () => {
    const w = new World();
    const id = "c-late";
    await committedBatch(w, id, preds(id), T0 + 3601);
    const { json } = await w.run(["--committer", pool(9), "batch", id]);
    const failed = json.checks.filter((c: { ok: boolean }) => !c.ok).map((c: { name: string }) => c.name);
    expect(failed.sort()).toEqual(["commit_window", "fee_payer_is_committer"]);
  });

  it("proof: inclusion proof of one record verifies against the on-chain root", async () => {
    const w = new World();
    const id = "c-proof";
    const { b, sig } = await committedBatch(w, id, preds(id));
    const { json, code } = await w.run(["proof", id, pool(2), "72", "--sig", sig]);
    expect(json).toMatchObject({ ok: true, data: { root: b.root } });
    expect(json.data.record).toMatchObject({ pool: pool(2), h: 72 });
    expect(code).toBe(0);
    const missing = await w.run(["proof", id, pool(7), "72", "--sig", sig]);
    expect(missing.json.ok).toBe(false);
  });

  it("outcomes: recomputes root, Brier from committed p_death, and the for= hash", async () => {
    const w = new World();
    const cid = "c-out";
    const recs = preds(cid, [0.2, 0.7]);
    await committedBatch(w, cid, recs);
    const mk = (i: number, status: OutcomeRecord["status"]) =>
      buildOutcomeRecord({
        predictionId: predictionId(cid, pool(i), 72),
        status,
        reason: status === "unresolvable" ? "ohlcv" : null,
        deathTime: status === "dead" ? T0 + 3600 * 72 : null,
        deathReason: status === "dead" ? "price" : null,
        endPrice: 0.000001,
        endPriceRatio: 0.08,
        endReserveUsd: 1000,
        tailVolumeUsd: 10,
        reserveObservedAt: T0 + 3600 * 73,
      });
    const outs = [mk(1, "alive"), mk(2, "dead")];
    const rb = await buildBatch(outs);
    const pmap = new Map(recs.map((r) => [predictionId(r.batch, r.pool, r.h), r.p_death]));
    const { brier } = resolveBatchBrier(outs, pmap);
    expect(formatBrier(brier)).toBe("0.0650");
    const rid = "r-2026-12-06T11Z-h72";
    w.serve(rid, rb.jsonl);
    const forHash = await commitBatchesHash([cid]);
    await w.commit(resolveMemo({ batchId: rid, root: rb.root, n: rb.n, brier, forHash }), T0 + 3600 * 75, rid);
    const { json, code } = await w.run(["outcomes", rid, "--deep"]);
    expect(json).toMatchObject({ ok: true, data: { n: 2, scored: 2, head_h: 72, commit_batches: [cid] } });
    expect(code).toBe(0);

    // A memo whose Brier differs from the recomputation fails.
    const rid2 = "r-bad";
    w.serve(rid2, rb.jsonl);
    await w.commit(resolveMemo({ batchId: rid2, root: rb.root, n: rb.n, brier: 0.01, forHash }), T0, rid2);
    const bad = await w.run(["outcomes", rid2]);
    expect(bad.json.checks.find((c: { name: string }) => c.name === "brier_matches_memo").ok).toBe(false);
  });

  it("all: walks the committer's signatures back to --since and verifies each commit memo", async () => {
    const w = new World();
    await committedBatch(w, "c-a", preds("c-a"));
    await committedBatch(w, "c-b", preds("c-b"));
    const { json, code } = await w.run(["--committer", signer.address, "all", "--since", "2026-01-01"]);
    expect(json.ok).toBe(true);
    expect(json.reports.map((r: { subject: string }) => r.subject).sort()).toEqual(["c-a", "c-b"]);
    expect(code).toBe(0);
    const none = await w.run(["--committer", signer.address, "all", "--since", "2030-01-01"]);
    expect(none.json.reports).toEqual([]);
  });

  it("all: ignores memo spam paid by others and unreadable txs; checks p= against the on-chain protocol memo", async () => {
    const w = new World();
    await w.commit(`RA1|protocol|${PROTOCOL}|${MODEL}`, T0 - 100);
    await committedBatch(w, "c-real", preds("c-real"));
    // Spam: a well-formed commit memo for a batch that does not exist, paid by someone else.
    await w.commit(
      commitMemo({ batchId: "c-fake", root: "f".repeat(64), n: 1, modelHash: MODEL, protocolSha256: PROTOCOL }),
      T0 + 10,
      undefined,
      spammer,
    );
    w.txs.set("1".repeat(88), { wire: "AAAA", blockTime: T0 + 20 }); // undecodable
    const { json, code } = await w.run(["--committer", signer.address, "all", "--since", "2026-01-01"]);
    expect(json).toMatchObject({ ok: true, foreign: 1, unreadable: ["1".repeat(88)], protocols: [PROTOCOL] });
    expect(json.reports.map((r: { subject: string }) => r.subject)).toEqual(["c-real"]);
    const p = json.reports[0].checks.find((c: { name: string }) => c.name === "protocol_matches_onchain_protocol_memo");
    expect(p).toMatchObject({ ok: true });
    expect(p.skipped).toBeUndefined();
    expect(code).toBe(0);
  });

  it("batch: --protocol-sig mismatch fails; no --committer reports the fee payer as not checked", async () => {
    const w = new World();
    const psig = await w.commit(`RA1|protocol|${"9".repeat(64)}|${MODEL}`, T0 - 100);
    await committedBatch(w, "c-p", preds("c-p"));
    const bad = await w.run(["--protocol-sig", psig, "batch", "c-p"]);
    expect(bad.json.checks.find((c: { name: string }) => c.name === "protocol_matches_onchain_protocol_memo").ok).toBe(
      false,
    );
    const fee = bad.json.checks.find((c: { name: string }) => c.name === "fee_payer_is_committer");
    expect(fee).toMatchObject({ skipped: true });
  });

  it("text output marks skipped checks and strips control characters", async () => {
    const w = new World();
    await committedBatch(w, "c-text", preds("c-text"));
    const lines: string[] = [];
    await buildProgram({ out: (l) => lines.push(l), makeDeps: () => w.deps() }).parseAsync([
      "node",
      "cli",
      "batch",
      "c-text",
    ]);
    expect(lines.some((l) => l.startsWith("  skip  fee_payer_is_committer"))).toBe(true);
    expect(lines.join("\n").includes(String.fromCharCode(27))).toBe(false);
    expect(sanitize("a\u001b[31mb\u202e")).toBe("a?[31mb?");
  });

  it("fetchBytes caps downloads by Content-Length and by streamed size", async () => {
    const big = (async () =>
      new Response("x", { headers: { "content-length": String(MAX_DOWNLOAD_BYTES + 1) } })) as unknown as typeof fetch;
    await expect(fetchBytes("https://x", big)).rejects.toThrow(DownloadTooLarge);
    const chunk = new Uint8Array(8 * 1024 * 1024);
    const stream = (async () =>
      new Response(
        new ReadableStream({
          pull(c) {
            c.enqueue(chunk);
          },
        }),
      )) as unknown as typeof fetch;
    await expect(fetchBytes("https://x", stream)).rejects.toThrow(DownloadTooLarge);
    const ok = (async () => new Response("abc")) as unknown as typeof fetch;
    expect(new TextDecoder().decode((await fetchBytes("https://x", ok)) ?? new Uint8Array())).toBe("abc");
  });

  it("reports errors as JSON with exit code 2", async () => {
    const w = new World();
    const { json, code } = await w.run(["batch", "c-missing"]);
    expect(json).toMatchObject({ ok: false, command: "batch" });
    expect(json.error).toMatch(/not found/);
    expect(code).toBe(2);
    const canon = canonicalize({ b: 1, a: 2 });
    expect(canon).toBe('{"a":2,"b":1}');
  });
});
