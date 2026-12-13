import { env, exports } from "cloudflare:workers";
import {
  buildBatch,
  buildPredictionRecords,
  ConfirmatoryResult,
  canonicalize,
  computeModelHash,
  confirmatoryResultSha256,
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
  commitConfirmatory,
  commitPredictionBatch,
  commitProtocol,
  manifestKey,
  runCommitter,
  SEND_MARGIN_S,
} from "../src/committer/committer";
import { autoCommitConfirmatory } from "../src/committer/confirmatory-cron";
import { D1CommitterStore } from "../src/committer/d1-store";
import {
  type Chain,
  type CommitterDeps,
  ConcurrencyConflict,
  InvariantViolation,
  type LogFields,
} from "../src/committer/ports";
import { r2PublicFiles } from "../src/committer/runtime";
import { modelKey } from "../src/predictor/model-store";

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
  lamports = 50_000_000n;
  async balance(): Promise<bigint> {
    return this.lamports;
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

describe("committer: isolation and races", () => {
  it("one broken in-flight batch does not block others; it is failed after repeated invariant errors", async () => {
    const bad = "c-broken";
    await seed(bad, 10, NOW - 50);
    // A built batch whose stored root does not match its members (InvariantViolation on every run).
    await env.DB.prepare(
      "INSERT INTO batches (batch_id, kind, created_at, n, merkle_root, memo, status) VALUES (?, 'commit', ?, 3, ?, 'RA1|x', 'built')",
    )
      .bind(bad, NOW, "0".repeat(64))
      .run();
    await env.DB.prepare("UPDATE predictions SET status = 'batched' WHERE batch_id = ?").bind(bad).run();
    const good = "c-good";
    await seed(good, 11, NOW - 40);

    const logs: { event: string; fields: LogFields }[] = [];
    const chain = new FakeChain({}, NOW + 2, null);
    const r1 = await runCommitter(deps(chain, NOW, logs));
    expect(r1.find((r) => r.batchId === bad)).toMatchObject({ state: "failed", error: "InvariantViolation" });
    expect(r1.find((r) => r.batchId === good)).toMatchObject({ state: "confirmed", n: 3 });
    expect(logs.some((l) => l.event === "committer.batch_error" && l.fields.batchId === bad)).toBe(true);

    await runCommitter(deps(chain, NOW + 1));
    const mid = await env.DB.prepare("SELECT status, failures FROM batches WHERE batch_id = ?").bind(bad).first();
    expect(mid).toEqual({ status: "built", failures: 2 });
    await runCommitter(deps(chain, NOW + 2));
    const after = await env.DB.prepare("SELECT status, failures, error FROM batches WHERE batch_id = ?")
      .bind(bad)
      .first<{ status: string; failures: number; error: string }>();
    expect(after).toMatchObject({ status: "failed", failures: 3 });
    expect(after?.error).toMatch(/InvariantViolation/);
    expect((await predStatus(bad)).every((p) => p.skip_reason === "commit_error")).toBe(true);
    expect(chain.sends).toHaveLength(1); // only the good batch was ever sent
  });

  it("skips malformed records as invalid_record and commits the rest", async () => {
    const id = "c-invalid";
    await seed(id, 12, NOW - 30);
    await seed(id, 13, NOW - 30);
    await env.DB.prepare(`UPDATE predictions SET record_jcs = '{"v":2}' WHERE id = ?`)
      .bind(predictionId(id, pool(13), 72))
      .run();
    const res = await commitPredictionBatch(deps(new FakeChain({}, NOW + 1, batchFileKey(id))), id);
    expect(res).toMatchObject({ state: "confirmed", n: 5, skipped: 1 });
    const st = (await predStatus(id)).find((p) => p.id === predictionId(id, pool(13), 72));
    expect(st).toMatchObject({ status: "skipped", skip_reason: "invalid_record" });
  });

  it("a run that loses the sealing race writes no public file (the winner's bytes stay)", async () => {
    const id = "c-race";
    await seed(id, 14, NOW - 20);
    const chain = new FakeChain({}, NOW + 1, batchFileKey(id));
    await commitPredictionBatch(deps(chain), id);
    const winner = await (await env.PUBLIC.get(batchFileKey(id)))?.text();

    // Loser: a stale read saw no batch row, and it has different pending rows for the same cycle.
    await seed(id, 15, NOW - 10);
    const d = deps(chain);
    const real = d.store;
    const stale: CommitterDeps["store"] = Object.create(real);
    stale.getBatch = async () => null;
    await expect(commitPredictionBatch({ ...d, store: stale }, id)).rejects.toThrow(ConcurrencyConflict);
    expect(await (await env.PUBLIC.get(batchFileKey(id)))?.text()).toBe(winner);
    expect(chain.sends).toHaveLength(1);
  });

  it("a ConcurrencyConflict in runCommitter is a lost race: pending, info log, no failure counted", async () => {
    const id = "c-lost-race";
    await seed(id, 17, NOW - 20);
    await env.DB.prepare(
      "INSERT INTO batches (batch_id, kind, created_at, n, merkle_root, memo, status) VALUES (?, 'commit', ?, 3, ?, 'RA1|x', 'built')",
    )
      .bind(id, NOW, "0".repeat(64))
      .run();
    const logs: { event: string; fields: LogFields }[] = [];
    const d = deps(new FakeChain({}, NOW + 1, null), NOW, logs);
    const racing: CommitterDeps["store"] = Object.create(d.store);
    racing.inFlightBatches = async () => [id];
    racing.cyclesWithPending = async () => [];
    racing.getBatch = async () => {
      throw new ConcurrencyConflict(`${id}: status moved before send`);
    };
    const res = await runCommitter({ ...d, store: racing });
    expect(res).toEqual([{ state: "pending", batchId: id, txSig: null, skipped: 0 }]);
    expect(logs.some((l) => l.event === "committer.lost_race" && l.fields.batchId === id)).toBe(true);
    expect(logs.some((l) => l.event === "committer.batch_error")).toBe(false);
    const row = await env.DB.prepare("SELECT failures, status FROM batches WHERE batch_id = ?").bind(id).first();
    expect(row).toEqual({ failures: 0, status: "built" });
  });

  it("a confirmed commit batch missing its JSONL or manifest gets them re-written", async () => {
    const id = "c-repair";
    const recs = await seed(id, 18, NOW - 20);
    const chain = new FakeChain({}, NOW + 1, null);
    await commitPredictionBatch(deps(chain), id);
    await env.PUBLIC.delete([batchFileKey(id), manifestKey(id)]);
    const store = new D1CommitterStore(env.DB);
    const res = await advanceBatch(deps(chain), (await store.getBatch(id)) ?? expect.fail("no batch"));
    expect(res.state).toBe("confirmed");
    expect(chain.sends).toHaveLength(1); // nothing re-sent
    const file = await env.PUBLIC.get(batchFileKey(id));
    expect((await buildBatch(parseBatchJsonl(new Uint8Array(await (file as R2ObjectBody).arrayBuffer())))).root).toBe(
      (await buildBatch(recs)).root,
    );
    const manifest = await (await env.PUBLIC.get(manifestKey(id)))?.json<Record<string, unknown>>();
    expect(manifest).toMatchObject({ batch_id: id, tx_sig: chain.sends[0], block_time: NOW + 1, slot: 4242 });
  });

  it("warns when the committer balance is below 0.01 SOL", async () => {
    const id = "c-poor";
    await seed(id, 16, NOW - 20);
    const logs: { event: string; fields: LogFields }[] = [];
    const chain = new FakeChain({}, NOW + 1, null);
    chain.lamports = 9_999_999n;
    await commitPredictionBatch(deps(chain, NOW, logs), id);
    expect(logs.find((l) => l.event === "committer.low_balance")?.fields).toMatchObject({ lamports: 9_999_999 });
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

describe("committer: confirmatory memo", () => {
  it("commits RA1|confirmatory once per analysis time and refuses a different result hash", async () => {
    const chain = new FakeChain({}, NOW, null);
    const at = 1_797_292_800;
    const sha = "9".repeat(64);
    const res = await commitConfirmatory(deps(chain), { analysisAt: at, resultSha256: sha });
    expect(res).toMatchObject({ state: "confirmed", batchId: `confirmatory-${at}` });
    expect(chain.prepares).toEqual([`RA1|confirmatory|${sha}|at=${at}`]);
    await commitConfirmatory(deps(chain), { analysisAt: at, resultSha256: sha });
    expect(chain.prepares).toHaveLength(1);
    await expect(commitConfirmatory(deps(chain), { analysisAt: at, resultSha256: "8".repeat(64) })).rejects.toThrow(
      InvariantViolation,
    );
    expect(await new D1CommitterStore(env.DB).getBatch(`confirmatory-${at}`)).toMatchObject({
      kind: "confirmatory",
      status: "confirmed",
      n: 0,
    });
  });
});

describe("admin: confirmatory commit route", () => {
  const auth = { authorization: "Bearer test-admin-token-0123456789-abcdefgh", "content-type": "application/json" };
  const at = 1_797_300_000;
  const result = ConfirmatoryResult.parse({
    v: 1,
    computed_at: at + 3600,
    status: "not_evaluable",
    analysis_at: at,
    window_end_cutoff: at - 30 * 3600,
    head: 24,
    fallback_used: true,
    primary_sample: { n: 8, pools: 7, deaths: 2, survivals: 6 },
    hashes: [MODEL],
    rates_hashes: [],
    baseline_a_head_hashes: [],
    unverified_hashes: [],
    order_violations: [],
    resolve_batches: ["r-2026-12-13T03:07Z-24-cccccccc"],
    rows_sha256: "7".repeat(64),
    n: 12,
    pools: 9,
    deaths: 3,
    unresolvable: 0,
    unresolved: 0,
    dropped_no_pa: 0,
    brier_model: 0.2,
    brier_a: 0.21,
    delta_brier: -0.01,
    ci_pool: null,
    ci_day: null,
    ci_used: null,
    resamples: 1000,
    seed: 20261203,
  });
  const post = (body: unknown, headers: Record<string, string> = auth) =>
    exports.default.fetch("http://engine/admin/commit/confirmatory", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });

  it("requires the token, 404s without a stored result, and dry-runs by default (nothing sent)", async () => {
    expect((await post({ analysis_at: at }, { "content-type": "application/json" })).status).toBe(401);
    expect((await post({ analysis_at: at })).status).toBe(404);
    expect((await post({ analysis_at: "x" })).status).toBe(400);
    await env.DB.prepare("INSERT INTO confirmatory_results (analysis_at, computed_at, json) VALUES (?, ?, ?)")
      .bind(at, result.computed_at, JSON.stringify(result))
      .run();
    const res = await post({ analysis_at: at });
    expect(res.status).toBe(200);
    const sha = await confirmatoryResultSha256(result);
    expect(await res.json()).toMatchObject({
      dry_run: true,
      analysis_at: at,
      result_sha256: sha,
      memo: `RA1|confirmatory|${sha}|at=${at}`,
      status: "not_evaluable",
      simulation: null, // committer secrets are not configured in tests
    });
    // A real send needs the committer; without its secrets it is refused and nothing is built.
    const send = await post({ analysis_at: at, dry_run: false });
    expect(send.status).toBe(503);
    expect(await new D1CommitterStore(env.DB).getBatch(`confirmatory-${at}`)).toBeNull();
  });
});

describe("automatic confirmatory memo", () => {
  const base = ConfirmatoryResult.parse({
    v: 1,
    computed_at: 1_797_400_000,
    status: "does_not_beat_a",
    analysis_at: 1_797_390_000,
    window_end_cutoff: 1_797_390_000 - 30 * 3600,
    head: 24,
    fallback_used: true,
    primary_sample: { n: 0, pools: 0, deaths: 0, survivals: 0 },
    hashes: [MODEL],
    rates_hashes: [],
    baseline_a_head_hashes: [],
    unverified_hashes: [],
    order_violations: [],
    resolve_batches: [],
    rows_sha256: "7".repeat(64),
    n: 300,
    pools: 200,
    deaths: 250,
    unresolvable: 0,
    unresolved: 0,
    dropped_no_pa: 0,
    brier_model: 0.21,
    brier_a: 0.2,
    delta_brier: 0.01,
    ci_pool: { lo: -0.01, hi: 0.03, valid: 1000 },
    ci_day: { lo: -0.02, hi: 0.04, valid: 1000 },
    ci_used: "day",
    resamples: 1000,
    seed: 20261203,
  });
  const store = (at: number) => {
    const r = { ...base, analysis_at: at };
    return env.DB.prepare("INSERT INTO confirmatory_results (analysis_at, computed_at, json) VALUES (?, ?, ?)")
      .bind(at, r.computed_at, JSON.stringify(r))
      .run()
      .then(() => confirmatoryResultSha256(r));
  };

  it("does nothing before the analysis time or without a stored result, then sends once, negative result included", async () => {
    const at = 1_797_390_000;
    const chain = new FakeChain({}, at + 100, null);
    const run = (now: number) => autoCommitConfirmatory(env.DB, async () => deps(chain, now), now, at);
    expect(await run(at + 10)).toBeNull();
    const sha = await store(at);
    expect(await run(at - 1)).toBeNull();
    expect(chain.prepares).toEqual([]);
    expect(await run(at + 60)).toMatchObject({ state: "confirmed" });
    expect(chain.prepares).toEqual([`RA1|confirmatory|${sha}|at=${at}`]);
    expect(await run(at + 3660)).toBeNull();
    expect(chain.sends).toHaveLength(1);
  });

  it("an unconfirmed send is checked on the next run, not sent twice", async () => {
    const at = 1_797_391_000;
    await store(at);
    const chain = new FakeChain({ wait: ["pending"] }, at + 100, null);
    const run = (now: number) => autoCommitConfirmatory(env.DB, async () => deps(chain, now), now, at);
    expect(await run(at + 60)).toMatchObject({ state: "pending" });
    expect(await run(at + 3660)).toMatchObject({ state: "confirmed" });
    expect(chain.sends).toHaveLength(1);
  });
});

describe("admin committer routes", () => {
  const auth = { authorization: "Bearer test-admin-token-0123456789-abcdefgh", "content-type": "application/json" };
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

  it("refuses a real protocol send unless PROTOCOL_HASH and MODEL_HASH are configured", async () => {
    const res = await exports.default.fetch("http://engine/admin/commit/protocol", {
      method: "POST",
      headers: auth,
      body,
    });
    expect(res.status).toBe(503);
    const json = await res.json<{ error: { code: string; message: string } }>();
    expect(json.error.code).toBe("not_configured");
    expect(json.error.message).toMatch(/PROTOCOL_HASH and MODEL_HASH/);
  });

  it("RA1|model: requires the token, validates, and refuses a model.json that does not load (dry run)", async () => {
    const url = "http://engine/admin/commit/model";
    const b = JSON.stringify({ model_hash: "b".repeat(64), prev_model_hash: "a".repeat(64) });
    expect((await exports.default.fetch(url, { method: "POST", body: b })).status).toBe(401);
    expect(
      (await exports.default.fetch(url, { method: "POST", headers: auth, body: JSON.stringify({ model_hash: "x" }) }))
        .status,
    ).toBe(400);
    const res = await exports.default.fetch(url, { method: "POST", headers: auth, body: b });
    expect(res.status).toBe(409);
    expect((await res.json<{ error: { code: string } }>()).error.code).toBe("model_refused");
    expect(await new D1CommitterStore(env.DB).getBatch(`model-${"b".repeat(12)}`)).toBeNull();
  });

  it("rejects bodies over 4 KB", async () => {
    const res = await exports.default.fetch("http://engine/admin/commit/protocol", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ pad: "x".repeat(5000) }),
    });
    expect(res.status).toBe(413);
  });

  it("refuses a protocol memo for a model whose card saw backfill rows (ADR 007)", async () => {
    const bodyM: Record<string, unknown> = {
      format: "rug-actuary-model/v1",
      model_id: "BF",
      kind: "rates",
      feature_version: "F1",
      label_version: "L1",
      features: [],
      rates: { "24": { p: 0.4, n: 100 }, "72": { p: 0.5, n: 100 }, "168": { p: 0.5, n: 100 } },
      lgd: { by_cohort: {}, default: 0.8 },
      survivor_loss: { by_cohort: {}, default: 0.1 },
      card: { data: { backfill_rows: 40 } },
    };
    const hash = await computeModelHash(bodyM);
    await env.PUBLIC.put(modelKey(hash), JSON.stringify({ ...bodyM, model_hash: hash }));
    const res = await exports.default.fetch("http://engine/admin/commit/protocol", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ protocol_sha256: "a".repeat(64), model_hash: hash, dry_run: true }),
    });
    expect(res.status).toBe(409);
    const json = await res.json<{ error: { code: string; message: string } }>();
    expect(json.error).toMatchObject({ code: "model_refused", message: expect.stringMatching(/backfill/) });
  });

  it("reports not_configured for a dry run without committer secrets (nothing is sent)", async () => {
    const res = await exports.default.fetch("http://engine/admin/commit/protocol", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ protocol_sha256: "a".repeat(64), model_hash: "b".repeat(64), dry_run: true }),
    });
    expect(res.status).toBe(503);
    const json = await res.json<{ error: { code: string; message: string } }>();
    expect(json.error.code).toBe("not_configured");
  });
});
