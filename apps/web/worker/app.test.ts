import {
  BatchDetail,
  BatchList,
  buildBatch,
  canonicalBytes,
  fromHex,
  leafHash,
  ModelResponse,
  PoolProofs,
  PredictionsResponse,
  ProofResponse,
  parseBatchJsonl,
  StatusResponse,
  TrackRecord,
  toHex,
  verifyProof,
  WalletResponse,
} from "@rug-actuary/core";
import { parseMemo } from "@rug-actuary/solana";
import { beforeAll, describe, expect, it } from "vitest";
import { API_RATE_LIMIT, app } from "./app";
import { type FixtureTables, loadFixtureTables } from "./data/fixture-source";

const env = { MODE: "fixtures" };
const get = (path: string, e: Record<string, unknown> = env) => app.request(path, {}, e);
const json = async (res: Response) => (await res.json()) as unknown;

let t: FixtureTables;
beforeAll(async () => {
  t = await loadFixtureTables();
});
const commitBatches = () => t.batches.filter((b) => b.kind === "commit");

describe("web worker basics", () => {
  it("serves /api/health with mode headers", async () => {
    const res = await get("/api/health");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-rug-actuary-mode")).toBe("fixtures");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.json()).toEqual({ ok: true, mode: "fixtures" });
  });

  it("returns a typed 404 for unknown API routes", async () => {
    const res = await get("/api/nope", { MODE: "live" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: { code: "not_found", message: "Unknown API route" } });
  });

  it("answers 503 in live mode without storage bindings", async () => {
    const res = await get("/api/track-record", { MODE: "live" });
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  // /api/rpc, /api/buy/build and /api/actions/* are implemented (worker/m5.test.ts).
  it("serves a synthetic, clearly flagged wallet in fixtures mode", async () => {
    const body0 = JSON.stringify({ address: "So11111111111111111111111111111111111111112" });
    const res = await app.request(
      "/api/wallet",
      {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": String(body0.length) },
        body: body0,
      },
      env,
    );
    expect(res.status).toBe(200);
    const body = WalletResponse.parse(await res.json());
    expect(body.synthetic).toBe(true);
    expect(body.mode).toBe("fixtures");
    expect(body.totals.tracked).toBeGreaterThan(0);
    expect(body.rows.some((r) => r.status === "not_tracked")).toBe(true);
    const els = body.rows.filter((r) => r.status === "ok").map((r) => r.el_usd ?? 0);
    expect(els).toEqual([...els].sort((a, b) => b - a));
  });
});

describe("GET /api/batches", () => {
  it("pages through every confirmed batch, newest first, without gaps", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res: Response = await get(`/api/batches?limit=7${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("public, max-age=60");
      const page = BatchList.parse(await res.json());
      seen.push(...page.batches.map((b) => b.batch_id));
      cursor = page.next_cursor;
    } while (cursor);
    const expected = [...t.batches]
      .sort((a, b) => b.created_at - a.created_at || (a.batch_id < b.batch_id ? 1 : -1))
      .map((b) => b.batch_id);
    expect(seen).toEqual(expected);
  });

  it("filters by kind; no explorer links for the synthetic signatures of fixtures mode", async () => {
    const page = BatchList.parse(await json(await get("/api/batches?kind=resolve&limit=100")));
    expect(page.batches.length).toBe(t.batches.filter((b) => b.kind === "resolve").length);
    for (const b of page.batches) {
      expect(b.kind).toBe("resolve");
      expect(b.tx_sig).toMatch(/^FixtureSyntheticNotATransaction/); // obviously fake, never a real signature
      expect(b.explorer_url).toBeNull();
      expect(b.public_url).toMatch(/\/public\/batches\/.+\.jsonl$/);
    }
    expect(page.batches.some((b) => b.brier !== null)).toBe(true);
  });

  it.each(["?limit=0", "?limit=101", "?kind=nope", "?foo=1", "?cursor=bad"])("rejects %s with 400", async (q) => {
    const res = await get(`/api/batches${q}`);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("bad_request");
  });
});

describe("GET /api/batches/:id", () => {
  it("returns batch meta, memo, tx link and the verify one-liner", async () => {
    const b = commitBatches()[0];
    if (!b) throw new Error("no commit batch");
    const res = await get(`/api/batches/${b.batch_id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
    const d = BatchDetail.parse(await res.json());
    expect(d.memo).toBe(b.memo);
    expect(d.merkle_root).toBe(b.merkle_root);
    expect(d.manifest_url).toBe(`http://localhost/public/batches/${b.batch_id}.tx.json`);
    expect(d.verify_command).toBe(`pnpm verify batch ${b.batch_id} --base-url http://localhost`);
  });

  it("adds --committer when COMMITTER_ADDRESS is set", async () => {
    const b = commitBatches()[0];
    const d = BatchDetail.parse(
      await json(await get(`/api/batches/${b?.batch_id}`, { ...env, COMMITTER_ADDRESS: t.pack.committer })),
    );
    expect(d.verify_command).toContain(`--committer ${t.pack.committer}`);
  });

  it("400 for an invalid id, 404 for an unknown one", async () => {
    expect((await get("/api/batches/%20bad")).status).toBe(400);
    expect((await get("/api/batches/c-2099-01-01T00:00Z")).status).toBe(404);
  });
});

describe("GET /api/batches/:id/proof/:pool/:h", () => {
  it("serves inclusion proofs that verify against the committed root (core verifyProof)", async () => {
    for (const b of commitBatches().slice(0, 3)) {
      const records = parseBatchJsonl(t.pack.files[`public/batches/${b.batch_id}.jsonl`] as string);
      for (const r of records.slice(0, 4)) {
        if (r.kind !== "prediction") throw new Error("not a prediction");
        const res = await get(`/api/batches/${b.batch_id}/proof/${r.pool}/${r.h}`);
        expect(res.status).toBe(200);
        const p = ProofResponse.parse(await res.json());
        expect(p.record).toEqual(r);
        expect(p.leaf).toBe(toHex(await leafHash(canonicalBytes(r))));
        expect(p.root).toBe(b.merkle_root);
        expect(await verifyProof(fromHex(p.leaf), p.proof, p.root)).toBe(true);
        const memo = parseMemo(b.memo);
        expect(memo?.kind === "commit" && memo.root).toBe(p.root);
      }
    }
  });

  it("a tampered proof does not verify", async () => {
    const b = commitBatches()[1];
    const r = parseBatchJsonl(t.pack.files[`public/batches/${b?.batch_id}.jsonl`] as string)[0];
    if (r?.kind !== "prediction") throw new Error("not a prediction");
    const p = ProofResponse.parse(await json(await get(`/api/batches/${b?.batch_id}/proof/${r.pool}/${r.h}`)));
    const bad = p.proof.map((s, i) =>
      i === 0 ? { ...s, side: s.side === "left" ? "right" : "left" } : s,
    ) as typeof p.proof;
    expect(await verifyProof(fromHex(p.leaf), bad, p.root)).toBe(false);
  });

  it("lists every head of a pool without :h", async () => {
    const b = commitBatches()[0];
    const r = parseBatchJsonl(t.pack.files[`public/batches/${b?.batch_id}.jsonl`] as string)[0];
    if (r?.kind !== "prediction") throw new Error("not a prediction");
    const p = PoolProofs.parse(await json(await get(`/api/batches/${b?.batch_id}/proof/${r.pool}`)));
    expect(p.proofs.map((x) => x.h)).toEqual([24, 72, 168]);
  });

  it("rejects bad heads / pools, 404 for a pool not in the batch, 501 for resolve batches", async () => {
    const b = commitBatches()[0];
    const r = parseBatchJsonl(t.pack.files[`public/batches/${b?.batch_id}.jsonl`] as string)[0];
    if (r?.kind !== "prediction") throw new Error("not a prediction");
    expect((await get(`/api/batches/${b?.batch_id}/proof/${r.pool}/25`)).status).toBe(400);
    expect((await get(`/api/batches/${b?.batch_id}/proof/not-a-pool/24`)).status).toBe(400);
    expect((await get(`/api/batches/${b?.batch_id}/proof/${t.pack.committer}/24`)).status).toBe(404);
    const resolve = t.batches.find((x) => x.kind === "resolve");
    expect((await get(`/api/batches/${resolve?.batch_id}/proof/${r.pool}/24`)).status).toBe(501);
    expect((await get(`/api/batches/protocol-P1/proof/${r.pool}/24`)).status).toBe(400);
  });
});

describe("GET /public/batches/:file", () => {
  it("serves the JSONL whose recomputed root equals the committed root, with CORS", async () => {
    const b = commitBatches()[2];
    const res = await get(`/public/batches/${b?.batch_id}.jsonl`);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("content-type")).toContain("application/x-ndjson");
    const built = await buildBatch(parseBatchJsonl(await res.text()));
    expect(built.root).toBe(b?.merkle_root);
  });

  it("serves the tx manifest the verifier reads", async () => {
    const b = commitBatches()[0];
    const res = await get(`/public/batches/${b?.batch_id}.tx.json`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ batch_id: b?.batch_id, tx_sig: b?.tx_sig, committer: t.pack.committer });
  });

  it.each(["nope.jsonl", "c-2099-01-01T00:00Z.jsonl", "x.txt", "%20.jsonl"])("404 for %s", async (f) => {
    expect((await get(`/public/batches/${f}`)).status).toBe(404);
  });
});

describe("GET /api/predictions", () => {
  it("lists the committed predictions of a pool with working proof links", async () => {
    const r = parseBatchJsonl(t.pack.files[`public/batches/${commitBatches()[0]?.batch_id}.jsonl`] as string)[0];
    if (r?.kind !== "prediction") throw new Error("not a prediction");
    const res = await get(`/api/predictions?pool=${r.pool}`);
    expect(res.status).toBe(200);
    const body = PredictionsResponse.parse(await res.json());
    expect(body.predictions.map((p) => p.h)).toEqual([24, 72, 168]);
    const first = body.predictions.find((p) => p.h === r.h);
    expect(first?.p_a).toBe(r.p_a);
    expect(first?.p_death).toBe(r.p_death);
    expect((await get(first?.proof_url ?? "")).status).toBe(200);
  });

  it("requires a base58 pool and nothing else", async () => {
    expect((await get("/api/predictions")).status).toBe(400);
    expect((await get("/api/predictions?pool=0OIl")).status).toBe(400);
    expect((await get(`/api/predictions?pool=${t.pack.committer}&x=1`)).status).toBe(400);
  });
});

describe("GET /api/track-record (fixtures)", () => {
  it("reports per head × model hash and pooled cells under protocol P1 §7–§8", async () => {
    const res = await get("/api/track-record");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    const tr = TrackRecord.parse(await res.json());
    expect(tr.empty).toBe(false);
    expect(tr.mode).toBe("fixtures");
    expect(tr).not.toHaveProperty("analysis");
    expect(tr.confirmatory.result).toBeNull();
    expect(tr.confirmatory.verdict).toMatch(/runs once at 2026-12-15/);
    expect(tr.snapshots.metrics_from).toBe("nightly");
    expect(tr.snapshots.hourly_at).toBeGreaterThan(tr.snapshots.nightly_at ?? Number.POSITIVE_INFINITY);
    expect(tr.frozen_at).toBeNull();
    expect(tr.protocol?.explorer_url).toBeNull();
    expect(tr.protocol?.kind).toBe("protocol");
    expect(tr.heads.map((h) => h.label)).toEqual(["dead at hour 24", "dead at hour 72", "dead at day 7"]);

    const [h24, h72, h168] = tr.heads;
    expect(h24?.pooled.sample).toBe("ok");
    expect(h24?.pooled.metrics?.brier.value).toBeGreaterThan(0);
    expect(h24?.pooled.metrics?.brier.lo).not.toBeNull(); // from the nightly snapshot
    expect(typeof h24?.pooled.metrics?.ece).toBe("number");
    // Both fixture models are rates (baseline A) models: no paired baseline-A comparison is published.
    expect(h24?.pooled.metrics?.baseline_a).toBeNull();
    expect(h24?.by_model.map((c) => c.sample)).toEqual(["ok", "insufficient_sample"]);
    expect(h24?.by_model[1]?.metrics).toBeNull();
    expect(h72?.pooled.sample).toBe("insufficient_sample");
    expect(h72?.pooled.metrics).toBeNull();
    expect(h168?.pooled.sample).toBe("no_data");
    expect(h168?.caveat).toContain("Not yet validated out of sample");
    expect(h24?.caveat).toBeNull();

    const skipped = h24?.by_model[0]?.counts.skipped ?? [];
    expect(skipped.find((s) => s.reason === "commit_late")?.n).toBeGreaterThan(0);
    const c = h24?.pooled.counts;
    if (!c) throw new Error("no counts");
    expect(c.due).toBe(c.committed + c.in_flight + c.skipped.reduce((s, x) => s + x.n, 0));
    expect(tr.scope_unknown.map((s) => s.reason).sort()).toEqual(["budget:trades_cap", "late", "snapshot_error"]);
    expect(tr.out_of_scope.map((s) => s.reason).sort()).toEqual(["activity", "reserve"]);
    expect(tr.validation).toHaveLength(6); // 3 heads × 2 hashes
    expect(tr.validation.every((v) => v.status === "not_applicable")).toBe(true);
    expect(tr.verify.base_url).toBe("http://localhost");
  });

  it("rejects query params", async () => {
    expect((await get("/api/track-record?x=1")).status).toBe(400);
  });
});

describe("GET /api/models/:hash", () => {
  it("serves the model and its card after re-checking model_hash", async () => {
    const hash = Object.keys(t.pack.models)[0] as string;
    const res = await get(`/api/models/${hash}`);
    expect(res.status).toBe(200);
    const m = ModelResponse.parse(await res.json());
    expect(m.model_hash).toBe(hash);
    expect(m.card?.synthetic).toBe(true);
  });

  it("400 for a malformed hash, 404 for an unknown one", async () => {
    expect((await get("/api/models/xyz")).status).toBe(400);
    expect((await get(`/api/models/${"0".repeat(64)}`)).status).toBe(404);
  });
});

describe("GET /api/status", () => {
  it("is cached for a minute and reports the gate as unavailable offline", async () => {
    const res = await get("/api/status");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    const s = StatusResponse.parse(await res.json());
    expect(s.gate).toEqual({ available: false, reason: "fixtures mode" });
    expect(s.latest.commit?.kind).toBe("commit");
    expect(s.totals.commit_batches).toBe(t.batches.filter((b) => b.kind === "commit").length);
    expect(s.totals.committed_records).toBeGreaterThan(0);
    // One timeline and the same numbers as the track record, in the demo.
    const tr = TrackRecord.parse(await json(await get("/api/track-record")));
    expect(s.generated_at).toBe(t.pack.now);
    expect(tr.generated_at).toBe(t.pack.now);
    expect(s.totals.resolved_records).toBe(tr.totals.resolved_records);
    expect(s.totals.committed_records).toBe(tr.totals.committed_records);
    expect(s.model_hash).toBe(s.latest.commit?.model_hash);
    expect(Math.max(...t.batches.map((b) => b.block_time ?? 0))).toBeLessThanOrEqual(s.generated_at);
  });
});

describe("per-IP rate limit on /api/*", () => {
  /** In-memory stand-in for the Workers Rate Limiting binding. */
  function fakeLimiter(limit: number) {
    const counts = new Map<string, number>();
    const keys: string[] = [];
    return {
      keys,
      limit: async ({ key }: { key: string }) => {
        keys.push(key);
        const n = counts.get(key) ?? 0;
        if (n >= limit) return { success: false };
        counts.set(key, n + 1);
        return { success: true };
      },
    };
  }
  const req = (path: string, bindings: Record<string, unknown>, ip: string) =>
    app.request(path, { headers: { "cf-connecting-ip": ip } }, bindings);

  it("keys by CF-Connecting-IP and answers a typed 429 with retry-after once the limit is hit", async () => {
    const limiter = fakeLimiter(2);
    const b = { MODE: "fixtures", API_LIMITER: limiter };
    expect((await req("/api/health", b, "1.1.1.1")).status).toBe(200);
    expect((await req("/api/health", b, "1.1.1.1")).status).toBe(200);
    const res = await req("/api/health", b, "1.1.1.1");
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe(String(API_RATE_LIMIT.periodS));
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toMatchObject({ error: { code: "rate_limited" } });
    expect((await req("/api/health", b, "2.2.2.2")).status).toBe(200);
    expect(limiter.keys).toContain("api:2.2.2.2");
  });

  it("does not limit public files, and fails open if the limiter throws", async () => {
    const file = t.batches.find((x) => x.kind === "commit");
    const pub = await req(
      `/public/batches/${file?.batch_id}.jsonl`,
      { MODE: "fixtures", API_LIMITER: fakeLimiter(0) },
      "3.3.3.3",
    );
    expect(pub.status).toBe(200);
    const broken = {
      MODE: "fixtures",
      API_LIMITER: {
        limit: async () => {
          throw new Error("limiter down");
        },
      },
    };
    expect((await req("/api/health", broken, "3.3.3.3")).status).toBe(200);
  });
});
