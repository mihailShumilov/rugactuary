import { env, exports } from "cloudflare:workers";
import {
  buildBatch,
  buildPredictionRecords,
  canonicalize,
  type DecisionPointInput,
  type HeadInput,
  leafHash,
  parseBatchJsonl,
  predictionId,
  toHex,
} from "@rug-actuary/core";
import type { CommitStatus, PreparedMemo, Signature } from "@rug-actuary/solana";
import { describe, expect, it } from "vitest";
import {
  advanceBatch,
  batchFileKey,
  commitPredictionBatch,
  commitProtocol,
  manifestKey,
  runCommitter,
  SEND_MARGIN_S,
} from "../src/committer/committer";
import { D1CommitterStore } from "../src/committer/d1-store";
import { type Chain, type CommitterDeps, InvariantViolation, type LogFields } from "../src/committer/ports";
import { r2PublicFiles } from "../src/committer/runtime";

const NOW = 1_796_300_000;
const PROTOCOL = "e".repeat(64);
const MODEL = "c".repeat(64);
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const pool = (i: number) => `P${B58[i % 58]}${"1".repeat(42)}`;

type Script = { wait?: CommitStatus["state"][]; status?: CommitStatus["state"][] };

/** Chain double: records every call; asserts the JSONL is public before any send. */
class FakeChain implements Chain {
  readonly address = "Comm1tter11111111111111111111111111111111111";
  prepares: string[] = [];
  sends: string[] = [];
  private n = 0;
  constructor(
    private readonly script: Script,
    private readonly blockTime: number,
    private readonly mustExist: string | null,
  ) {}
  async prepare(memo: string): Promise<PreparedMemo> {
    this.prepares.push(memo);
    this.n++;
    return {
      signature: `sig${this.n}${"x".repeat(60)}` as Signature,
      wire: "AA==" as PreparedMemo["wire"],
      lastValidBlockHeight: 1000n + BigInt(this.n),
      computeUnitLimit: 20_000,
      microLamports: 1_000n,
      unitsConsumed: 5_000n,
    };
  }
  async send(p: PreparedMemo): Promise<Signature> {
    if (this.mustExist) expect(await env.PUBLIC.head(this.mustExist)).not.toBeNull();
    this.sends.push(p.signature);
    return p.signature;
  }
  private result(signature: Signature, state: CommitStatus["state"] | undefined): CommitStatus {
    switch (state ?? "confirmed") {
      case "confirmed":
        return { state: "confirmed", signature, slot: 4242n, blockTime: this.blockTime };
      case "failed":
        return { state: "failed", signature, error: "x" };
      case "expired":
        return { state: "expired", signature };
      default:
        return { state: "pending", signature };
    }
  }
  async status(signature: Signature): Promise<CommitStatus> {
    return this.result(signature, this.script.status?.shift());
  }
  async wait(signature: Signature): Promise<CommitStatus> {
    return this.result(signature, this.script.wait?.shift());
  }
}

function deps(chain: Chain, now = NOW, logs: { event: string; fields: LogFields }[] = []): CommitterDeps {
  return {
    store: new D1CommitterStore(env.DB),
    files: r2PublicFiles(env.PUBLIC),
    chain,
    now: () => now,
    log: (_level, event, fields = {}) => logs.push({ event, fields }),
    protocolHash: PROTOCOL,
    publicBaseUrl: "https://ra.example",
  };
}

const head: HeadInput = { pDeath: 0.42, pA: 0.3, pB: null, lgd: 0.9, elFrac: 0.378 };

/** Insert one decision point (3 heads) as pending predictions + its decision_points row. */
async function seed(batch: string, i: number, t0: number, offsetH: 1 | 6 | 24 | 72 = 6) {
  const dp: DecisionPointInput = {
    batch,
    pool: pool(i),
    mint: `M${"1".repeat(42)}`,
    dex: "pumpswap",
    quote: "SOL",
    t0,
    offsetH,
    model: MODEL,
    fv: "F1",
    lv: "L1",
    featuresSha256: "d".repeat(64),
    gtScoreT0: 40,
    priceT0: 0.00001234,
    reserveT0: 30_000,
  };
  const recs = buildPredictionRecords(dp, { 24: head, 72: head, 168: head });
  await env.DB.prepare(
    "INSERT OR IGNORE INTO decision_points (pool_address, offset_h, due_at, status) VALUES (?, ?, ?, 'done')",
  )
    .bind(dp.pool, offsetH, t0 - 60)
    .run();
  for (const r of recs) {
    const jcs = canonicalize(r);
    await env.DB.prepare(
      `INSERT INTO predictions (id, batch_id, pool_address, t0, offset_h, h, model_hash, feature_version, label_version,
        p_death, el_frac, lgd, price_t0, reserve_t0, gt_score_t0, record_jcs, leaf_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'F1', 'L1', ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        predictionId(batch, r.pool, r.h),
        batch,
        r.pool,
        t0,
        offsetH,
        r.h,
        MODEL,
        r.p_death,
        r.el_frac,
        r.lgd,
        r.price_t0,
        r.reserve_t0,
        r.gt_score_t0,
        jcs,
        toHex(await leafHash(new TextEncoder().encode(jcs))),
      )
      .run();
  }
  return recs;
}

const predStatus = async (batch: string) =>
  (
    await env.DB.prepare("SELECT id, status, skip_reason FROM predictions WHERE batch_id = ? ORDER BY id")
      .bind(batch)
      .all<{ id: string; status: string; skip_reason: string | null }>()
  ).results;

describe("committer: prediction batches", () => {
  it("writes JSONL before sending, confirms, stores sig/slot/block_time, and is idempotent", async () => {
    const id = "c-2026-12-03T10:15Z";
    const recs = [...(await seed(id, 1, NOW - 600)), ...(await seed(id, 2, NOW - 500))];
    const chain = new FakeChain({}, NOW + 5, batchFileKey(id));
    const res = await commitPredictionBatch(deps(chain), id);
    expect(res).toMatchObject({ state: "confirmed", n: 6, slot: 4242, blockTime: NOW + 5, skipped: 0 });
    expect(chain.sends).toHaveLength(1);

    const expected = await buildBatch(recs);
    const row = await env.DB.prepare("SELECT * FROM batches WHERE batch_id = ?")
      .bind(id)
      .first<Record<string, unknown>>();
    expect(row).toMatchObject({
      kind: "commit",
      status: "confirmed",
      n: 6,
      merkle_root: expected.root,
      tx_sig: chain.sends[0],
      slot: 4242,
      block_time: NOW + 5,
      public_url: `https://ra.example/public/batches/${id}.jsonl`,
    });
    expect(row?.memo).toBe(`RA1|commit|${id}|${expected.root}|n=6|m=${MODEL.slice(0, 12)}|p=${PROTOCOL.slice(0, 12)}`);
    const file = await env.PUBLIC.get(batchFileKey(id));
    const bytes = new Uint8Array(await (file as R2ObjectBody).arrayBuffer());
    expect((await buildBatch(parseBatchJsonl(bytes))).root).toBe(expected.root);
    const manifest = await (await env.PUBLIC.get(manifestKey(id)))?.json<Record<string, unknown>>();
    expect(manifest).toMatchObject({ batch_id: id, tx_sig: chain.sends[0], block_time: NOW + 5, n: 6 });
    expect((await predStatus(id)).every((p) => p.status === "committed")).toBe(true);

    const again = await commitPredictionBatch(deps(chain), id);
    expect(again).toMatchObject({ state: "confirmed", txSig: chain.sends[0] });
    expect(chain.prepares).toHaveLength(1);
  });

  it("marks records that cannot meet s − t0 ≤ 3600 as skipped: commit_late and excludes them from the root", async () => {
    const id = "c-late";
    const late = await seed(id, 3, NOW - 3600 + SEND_MARGIN_S - 1);
    const ok = await seed(id, 4, NOW - 100);
    const chain = new FakeChain({}, NOW + 3, batchFileKey(id));
    const res = await commitPredictionBatch(deps(chain), id);
    expect(res).toMatchObject({ state: "confirmed", n: 3, skipped: 3 });
    const row = await env.DB.prepare("SELECT merkle_root FROM batches WHERE batch_id = ?").bind(id).first();
    expect(row?.merkle_root).toBe((await buildBatch(ok)).root);
    const st = await predStatus(id);
    const lateIds = new Set(late.map((r) => predictionId(id, r.pool, r.h)));
    for (const p of st) {
      if (lateIds.has(p.id)) expect(p).toMatchObject({ status: "skipped", skip_reason: "commit_late" });
      else expect(p.status).toBe("committed");
    }
    const dp = await env.DB.prepare("SELECT status, reason FROM decision_points WHERE pool_address = ?")
      .bind(pool(3))
      .first();
    expect(dp).toMatchObject({ status: "skipped", reason: "commit_late" });
  });

  it("checks the previous signature before re-sending; re-sends only after expiry", async () => {
    const id = "c-resend";
    await seed(id, 5, NOW - 60);
    const chain = new FakeChain({ wait: ["pending"] }, NOW + 200, batchFileKey(id));
    expect(await commitPredictionBatch(deps(chain), id)).toMatchObject({ state: "pending" });
    expect(chain.sends).toHaveLength(1);

    // Next run: still pending → no re-send.
    const chain2 = Object.assign(new FakeChain({ status: ["pending"] }, NOW + 200, null), {});
    expect(await commitPredictionBatch(deps(chain2, NOW + 60), id)).toMatchObject({ state: "pending" });
    expect(chain2.sends).toHaveLength(0);

    // Next run: expired → new blockhash, new signature, confirmed.
    const chain3 = new FakeChain({ status: ["expired"] }, NOW + 200, batchFileKey(id));
    const res = await commitPredictionBatch(deps(chain3, NOW + 120), id);
    expect(res).toMatchObject({ state: "confirmed", blockTime: NOW + 200 });
    expect(chain3.sends).toHaveLength(1);
    const row = await env.DB.prepare("SELECT tx_sig, status FROM batches WHERE batch_id = ?").bind(id).first();
    expect(row).toEqual({ tx_sig: chain3.sends[0], status: "confirmed" });
  });

  it("fails the whole batch as commit_late when a re-send would be too late", async () => {
    const id = "c-expired-late";
    const t0 = NOW - 60;
    await seed(id, 6, t0);
    const chain = new FakeChain({ wait: ["expired", "expired"] }, NOW, batchFileKey(id));
    // Two sends in this run, both expire → pending (left for the next run).
    expect(await commitPredictionBatch(deps(chain), id)).toMatchObject({ state: "pending" });
    expect(chain.sends).toHaveLength(2);
    const later = new FakeChain({ status: ["expired"] }, NOW, null);
    const res = await commitPredictionBatch(deps(later, t0 + 3600 - SEND_MARGIN_S + 1), id);
    expect(res).toMatchObject({ state: "failed", error: "commit_late", skipped: 3 });
    expect(later.sends).toHaveLength(0);
    expect((await predStatus(id)).map((p) => p.skip_reason)).toEqual(["commit_late", "commit_late", "commit_late"]);
  });

  it("logs (but keeps) records whose confirmed block_time breaks the window", async () => {
    const id = "c-window";
    await seed(id, 7, NOW - 100);
    const logs: { event: string; fields: LogFields }[] = [];
    const chain = new FakeChain({}, NOW - 100 + 3601, batchFileKey(id));
    expect(await commitPredictionBatch(deps(chain, NOW, logs), id)).toMatchObject({ state: "confirmed" });
    expect(logs.find((l) => l.event === "committer.window_violated")?.fields).toMatchObject({ violations: 3 });
  });

  it("runCommitter seals pending cycles and skips stragglers of a sealed batch", async () => {
    const id = "c-run";
    await seed(id, 8, NOW - 30);
    const chain = new FakeChain({}, NOW + 2, batchFileKey(id));
    const results = await runCommitter(deps(chain));
    expect(results.find((r) => r.batchId === id)).toMatchObject({ state: "confirmed", n: 3 });
    await seed(id, 9, NOW - 10);
    await runCommitter(deps(chain));
    const straggler = (await predStatus(id)).filter((p) => p.id.includes(pool(9)));
    expect(straggler.every((p) => p.skip_reason === "batch_sealed")).toBe(true);
  });
});

describe("committer: protocol memo", () => {
  it("commits RA1|protocol once and refuses a different memo for the same protocol hash", async () => {
    const chain = new FakeChain({}, NOW, null);
    const sha = "f".repeat(64);
    const res = await commitProtocol(deps(chain), { protocolSha256: sha, modelHash: MODEL });
    expect(res).toMatchObject({ state: "confirmed", batchId: `protocol-${sha.slice(0, 12)}` });
    expect(chain.prepares).toEqual([`RA1|protocol|${sha}|${MODEL}`]);
    await commitProtocol(deps(chain), { protocolSha256: sha, modelHash: MODEL });
    expect(chain.prepares).toHaveLength(1);
    await expect(commitProtocol(deps(chain), { protocolSha256: sha, modelHash: "1".repeat(64) })).rejects.toThrow(
      InvariantViolation,
    );
    const row = await new D1CommitterStore(env.DB).getBatch(`protocol-${sha.slice(0, 12)}`);
    expect(row).toMatchObject({ kind: "protocol", status: "confirmed", n: 0 });
    expect(await advanceBatch(deps(chain), row as NonNullable<typeof row>)).toMatchObject({ state: "confirmed" });
  });
});

describe("admin committer routes", () => {
  const auth = { authorization: "Bearer test-admin-token-0123456789", "content-type": "application/json" };
  const body = JSON.stringify({ protocol_sha256: "a".repeat(64), model_hash: "b".repeat(64) });

  it("requires the admin bearer token", async () => {
    const res = await exports.default.fetch("http://engine/admin/commit/protocol", { method: "POST", body });
    expect(res.status).toBe(401);
  });

  it("validates the body", async () => {
    const res = await exports.default.fetch("http://engine/admin/commit/protocol", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ protocol_sha256: "nope" }),
    });
    expect(res.status).toBe(400);
  });

  it("reports not_configured without committer secrets and never sends", async () => {
    const res = await exports.default.fetch("http://engine/admin/commit/protocol", {
      method: "POST",
      headers: auth,
      body,
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: "not_configured" } });
  });
});
