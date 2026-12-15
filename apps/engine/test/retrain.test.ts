import { env, exports } from "cloudflare:workers";
import {
  CONFIRMATORY_ANALYSIS_AT,
  ConfirmatoryResult,
  computeModelHash,
  confirmatoryResultSha256,
} from "@rug-actuary/core";
import { activeModelHash } from "@rug-actuary/db";
import { confirmatoryMemo, modelMemo } from "@rug-actuary/solana";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import m1a from "../../../docs/decisions/data/m1-a/model.json";
import m3 from "../../../docs/decisions/data/m3/model.json";
import { admin } from "../src/admin";
import { ERROR_RETRY_S, handlePoolJobs } from "../src/consumer/pool-job";
import { clearModelCache, modelKey } from "../src/predictor/model-store";
import { gateFailures } from "../src/retrain/gates";
import { FIRST_BUILD_AT, releaseRefusal, retrain } from "../src/retrain/routes";

const TOKEN = "retrain-token-0123456789-abcdefghijk";
const M1 = "44d2bbbbf0ace26821294dc94bdbf27d0be55a2f4166fa057d203c6484495610";
const AFTER = CONFIRMATORY_ANALYSIS_AT + 29 * 3600; // 16 Dec 05:00 UTC
const SHA = "e".repeat(64);
const on = (o: Partial<Env> = {}): Env =>
  Object.assign({}, env, { MODE: "live", RETRAIN_ENABLED: "true", RETRAIN_TOKEN: TOKEN, MODEL_HASH: M1 }, o);

type TestModel = {
  loss_head: number;
  heads: Record<"24" | "72" | "168", { kind: string; calibration?: { x: number[]; y: number[] } }>;
  card: { splits: { cut_rule: unknown } };
};
const setLevels = (m: TestModel, y: number[]) => {
  const c = m.heads["24"].calibration;
  if (!c) throw new Error("M3 has a calibrated 24 h head");
  c.x = [0.1, 0.3, 0.5, 0.7, 0.8, 0.9];
  c.y = y;
};

/** M3's real model.json, changed into one that meets every ADR 012 gate, then `mutate`d. */
async function passing(mutate: (m: TestModel) => void = () => {}): Promise<Record<string, unknown>> {
  const m = structuredClone(m3) as unknown as TestModel;
  m.loss_head = 24;
  m.card.splits.cut_rule = {
    rule: "cal20pct (ADR 012)",
    min_validation_pools: 100,
    calibration_pool_percent: 20,
    fold_pools: { train: 800, calibration: 200 },
    minimums: { train: 100, train_per_class: 10, calibration: 50, calibration_per_class: 20 },
  };
  setLevels(m, [0.1, 0.25, 0.4, 0.55, 0.7, 0.999]);
  mutate(m);
  const body = Object.fromEntries(Object.entries(m).filter(([k]) => k !== "model_hash"));
  return { ...body, model_hash: await computeModelHash(body) };
}

const call = async (e: Env, path: string, body?: unknown, token = TOKEN) =>
  retrain.request(
    path,
    {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    e,
  );
const built = (model: unknown, failures: string[] = []) => ({ status: "built", export_sha256: SHA, failures, model });

async function storeConfirmatory(status: string, memo: string): Promise<void> {
  // Only `status` is read here; the resolver tests cover the full result.
  vi.spyOn(ConfirmatoryResult, "parse").mockImplementation((x) => x as ConfirmatoryResult);
  await env.DB.prepare("INSERT INTO confirmatory_results (analysis_at, computed_at, json) VALUES (?, ?, ?)")
    .bind(CONFIRMATORY_ANALYSIS_AT, AFTER - 3600, JSON.stringify({ status }))
    .run();
  await env.DB.prepare(
    "INSERT INTO batches (batch_id, kind, created_at, n, memo, status) VALUES (?, 'confirmatory', ?, 0, ?, ?)",
  )
    .bind(
      `confirmatory-${CONFIRMATORY_ANALYSIS_AT}`,
      AFTER - 1800,
      confirmatoryMemo(await confirmatoryResultSha256({ status } as ConfirmatoryResult), CONFIRMATORY_ANALYSIS_AT),
      memo,
    )
    .run();
}

async function confirmModelMemo(hash: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO batches (batch_id, kind, created_at, n, model_hash, memo, status, block_time)
     VALUES (?, 'model', ?, 0, ?, ?, 'confirmed', ?)`,
  )
    .bind(`model-${hash.slice(0, 12)}`, AFTER, hash, modelMemo(hash, M1), AFTER)
    .run();
}

/** Storage is shared by the tests of a file; the append-only triggers are lifted only to empty the tables. */
async function resetTables(): Promise<void> {
  const tables = ["confirmatory_results", "model_builds", "model_validations", "model_activations"];
  const { results } = await env.DB.prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger'").all<{
    name: string;
    tbl_name: string;
    sql: string;
  }>();
  const triggers = results.filter((t) => tables.includes(t.tbl_name));
  expect(triggers).toHaveLength(8);
  await env.DB.batch([
    ...triggers.map((t) => env.DB.prepare(`DROP TRIGGER ${t.name}`)),
    ...tables.map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
    env.DB.prepare("DELETE FROM batches"),
    ...triggers.map((t) => env.DB.prepare(t.sql)),
  ]);
}

beforeEach(async () => {
  await resetTables();
  vi.useFakeTimers({ now: AFTER * 1000, toFake: ["Date"] });
  clearModelCache();
  await env.RAW.put(
    "datasets/F1/L1/2026-12-16.manifest.json",
    JSON.stringify({ sha256_jsonl: SHA, created_at: AFTER - 5700 }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("retrain token", () => {
  it("opens /retrain only, and the admin token does not open it", async () => {
    expect((await call(on(), "/status", undefined, "wrong")).status).toBe(401);
    expect((await call(on(), "/status", undefined, "test-admin-token-0123456789-abcdefgh")).status).toBe(401);
    expect((await call(on({ RETRAIN_TOKEN: "short" }), "/status", undefined, "short")).status).toBe(401);
    expect((await call(on({ ADMIN_TOKEN: TOKEN }), "/status")).status).toBe(401); // one token for both is refused
    expect((await call(on(), "/status")).status).toBe(200);
    const admin = await exports.default.fetch("http://engine/admin/health", {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(admin.status).toBe(401);
  });

  it("serves dataset exports and nothing else from the RAW bucket", async () => {
    await env.RAW.put("secret.json", "{}");
    expect((await call(on(), "/dataset/2026-12-16.manifest.json")).status).toBe(200);
    for (const p of ["secret.json", "..%2F..%2Fsecret.json", "2026-12-15.json", "2026-12-17.jsonl.gz"])
      expect((await call(on(), `/dataset/${p}`)).status).toBe(404);
  });
});

describe("gates (ADR 012)", () => {
  it("passes a complete model and fails M3 and each single defect", async () => {
    expect(gateFailures(await passing())).toEqual([]);
    expect(gateFailures(m3).length).toBeGreaterThan(0);
    const one = async (f: (m: TestModel) => void) => gateFailures(await passing(f));
    expect(
      await one((m) => {
        m.heads["72"] = m.heads["24"];
      }),
    ).toEqual([expect.stringMatching(/72 h head is trained/)]);
    expect(
      await one((m) => {
        m.loss_head = 72;
      }),
    ).toEqual([expect.stringMatching(/loss_head/)]);
    expect(await one((m) => setLevels(m, [0.1, 0.2, 0.2, 0.3, 0.4, 0.999]))).toEqual([
      expect.stringMatching(/4 distinct levels/),
    ]);
    expect(gateFailures({})).toHaveLength(1);
  });
});

describe("release conditions (ADR 012 §3)", () => {
  it("refuses until the switch, the time, the stored result, its memo and the verdict all hold", async () => {
    expect(await releaseRefusal(on({ RETRAIN_ENABLED: "false" }), AFTER)).toMatch(/RETRAIN_ENABLED/);
    expect(await releaseRefusal(on(), CONFIRMATORY_ANALYSIS_AT - 1)).toMatch(/analysis time/);
    expect(await releaseRefusal(on(), AFTER)).toMatch(/not stored/);
    await storeConfirmatory("beats_a", "sent");
    expect(await releaseRefusal(on(), AFTER)).toMatch(/memo is not confirmed/);
    await env.DB.prepare("UPDATE batches SET status = 'confirmed' WHERE kind = 'confirmatory'").run();
    expect(await releaseRefusal(on(), AFTER)).toBeNull();
    await env.DB.prepare("UPDATE batches SET memo = 'RA1|other' WHERE kind = 'confirmatory'").run();
    expect(await releaseRefusal(on(), AFTER)).toMatch(/does not commit the stored result/);
  });

  it.each(["does_not_beat_a", "not_evaluable", "protocol_failure"])("refuses after %s", async (status) => {
    await storeConfirmatory(status, "confirmed");
    expect(await releaseRefusal(on(), AFTER)).toMatch(/§9/);
  });
});

describe("POST /build", () => {
  it("is closed while switched off, before the first build date, and for another export", async () => {
    const body = built(await passing());
    expect((await call(on({ RETRAIN_ENABLED: "false" }), "/build", body)).status).toBe(409);
    expect((await call(on(), "/build", { ...body, export_sha256: "f".repeat(64) })).status).toBe(409);
    vi.setSystemTime((FIRST_BUILD_AT - 60) * 1000);
    expect(await (await call(on(), "/build", body)).text()).toMatch(/too_early/);
    expect(await (await call(on(), "/status")).json()).toMatchObject({ build_allowed: false });
  });

  it("records one build a day, publishes failed ones too, and cannot be edited", async () => {
    const good = await passing();
    const res = await call(on(), "/build", built(good, ["TS parity test failed (exit 1)"]));
    expect(await res.json()).toMatchObject({ status: "gate_failed", model_hash: good.model_hash });
    expect(await env.PUBLIC.head(modelKey(String(good.model_hash)))).not.toBeNull();
    // Dropping the failure on a second call does not turn it into a pass.
    expect((await call(on(), "/build", built(good))).status).toBe(409);
    expect((await call(on(), "/build", { status: "no_split", export_sha256: SHA, reason: "x" })).status).toBe(409);
    await expect(env.DB.prepare("UPDATE model_builds SET status = 'passed'").run()).rejects.toThrow(/immutable/);
    await expect(env.DB.prepare("DELETE FROM model_builds").run()).rejects.toThrow(/immutable/);
  });

  it("applies its own gates and refuses a tampered model", async () => {
    const bad = await passing((m) => {
      m.loss_head = 72;
    });
    expect((await call(on(), "/build", built({ ...bad, loss_head: 24 }))).status).toBe(400);
    expect(await (await call(on(), "/build", built(bad))).json()).toMatchObject({ status: "gate_failed" });
  });
});

describe("commit, validation and activation", () => {
  it("activates only today's passed build with a confirmed memo, and the pointer moves once", async () => {
    const model = await passing();
    const hash = String(model.model_hash);
    const h = { model_hash: hash };
    await storeConfirmatory("beats_a", "confirmed");
    expect((await call(on(), "/commit", h)).status).toBe(409); // not built
    expect((await call(on(), "/activate", h)).status).toBe(409);
    expect((await call(on(), "/build", built(model))).status).toBe(200);
    expect((await call(on(), "/activate", h)).status).toBe(409); // no memo
    const report = { format: "rug-actuary-report/v1", model_hash: hash, heads: { "24": { status: "ok" } } };
    expect((await call(on(), "/validation", { ...h, report })).status).toBe(409); // scored only after the memo
    expect((await call(on(), "/commit", h)).status).toBe(503); // every check passed; tests have no committer key
    await confirmModelMemo(hash);
    expect((await call(on(), "/validation", { ...h, report })).status).toBe(200);
    expect((await call(on(), "/validation", { ...h, report })).status).toBe(409); // once
    expect(await activeModelHash(env.DB, M1)).toBe(M1);
    expect(await (await call(on(), "/activate", h)).json()).toMatchObject({ activated: true });
    expect(await (await call(on(), "/activate", h)).json()).toMatchObject({ activated: false });
    expect(await activeModelHash(env.DB, M1)).toBe(hash);
    await expect(env.DB.prepare("DELETE FROM model_activations").run()).rejects.toThrow(/immutable/);
  });

  it("a night that stopped after its memo is activated later, and a rollback is not undone", async () => {
    const model = await passing();
    const hash = String(model.model_hash);
    const h = { model_hash: hash };
    await storeConfirmatory("beats_a", "confirmed");
    await call(on(), "/build", built(model));
    await confirmModelMemo(hash);
    vi.setSystemTime((AFTER + 86400) * 1000);
    expect(await (await call(on(), "/status")).json()).toMatchObject({ pending_release: hash, active_model_hash: M1 });
    expect((await call(on(), "/commit", h)).status).toBe(409); // a memo only on the build's own day
    expect((await call(on(), "/activate", h)).status).toBe(200);
    expect(await (await call(on(), "/status")).json()).toMatchObject({
      pending_release: null,
      active_model_hash: hash,
    });
    await env.DB.prepare(
      "INSERT INTO model_activations (model_hash, prev_model_hash, activated_at, source, reason) VALUES (?, ?, 1, 'manual', 'rollback')",
    )
      .bind(M1, hash)
      .run();
    expect((await call(on(), "/activate", h)).status).toBe(409);
    expect(await (await call(on(), "/status")).json()).toMatchObject({ pending_release: null });
    expect(await activeModelHash(env.DB, M1)).toBe(M1);
  });

  it("refuses a build whose model.json is missing from R2", async () => {
    const model = await passing();
    const h = { model_hash: String(model.model_hash) };
    await storeConfirmatory("beats_a", "confirmed");
    await call(on(), "/build", built(model));
    await confirmModelMemo(h.model_hash);
    await env.PUBLIC.delete(modelKey(h.model_hash));
    expect((await call(on(), "/commit", h)).status).toBe(409);
    expect((await call(on(), "/activate", h)).status).toBe(409);
  });

  it("the owner's switch needs a reason and refuses a build that failed its gates", async () => {
    const switchTo = async (body: unknown) =>
      admin.request(
        "/activate-model",
        {
          method: "POST",
          headers: { authorization: `Bearer ${env.ADMIN_TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        on(),
      );
    const reason = "a reason long enough";
    const failed = String((await passing()).model_hash);
    await call(on(), "/build", built(await passing(), ["TS parity test failed (exit 1)"]));
    await confirmModelMemo(failed);
    expect((await switchTo({ model_hash: failed })).status).toBe(400);
    const res = await switchTo({ model_hash: failed, reason });
    expect(res.status).toBe(409);
    expect(await res.text()).toMatch(/recorded as gate_failed/);
    expect(await activeModelHash(env.DB, M1)).toBe(M1);

    // The §9 model: M1's frozen baseline A, published before the result (ADR 012 §3).
    const baselineA = String(m1a.model_hash);
    await env.PUBLIC.put(modelKey(baselineA), JSON.stringify(m1a));
    expect((await switchTo({ model_hash: baselineA, reason })).status).toBe(409); // no memo yet
    await confirmModelMemo(baselineA);
    vi.setSystemTime((CONFIRMATORY_ANALYSIS_AT - 60) * 1000);
    expect((await switchTo({ model_hash: baselineA, reason })).status).toBe(409);
    vi.setSystemTime(AFTER * 1000);
    expect((await switchTo({ model_hash: baselineA, reason })).status).toBe(200);
    expect(await activeModelHash(env.DB, M1)).toBe(baselineA);
  });

  it("a failed lookup of the active model delays the whole batch instead of failing it", async () => {
    const retry = vi.fn();
    const DB = { prepare: () => ({ first: () => Promise.reject(new Error("D1 is down")) }) } as unknown as D1Database;
    const batch = {
      messages: [
        { body: {}, retry },
        { body: {}, retry },
      ],
    } as unknown as MessageBatch<unknown>;
    await handlePoolJobs(batch, on({ DB }), { fetchImpl: fetch, log: () => {} });
    expect(retry.mock.calls).toEqual([[{ delaySeconds: ERROR_RETRY_S }], [{ delaySeconds: ERROR_RETRY_S }]]);
  });

  it("never commits or activates when §9 applies, even for a model that passed", async () => {
    const model = await passing();
    const h = { model_hash: String(model.model_hash) };
    await storeConfirmatory("does_not_beat_a", "confirmed");
    expect(await (await call(on(), "/build", built(model))).json()).toMatchObject({ status: "passed" });
    await confirmModelMemo(h.model_hash);
    expect((await call(on(), "/commit", h)).status).toBe(409);
    expect((await call(on(), "/activate", h)).status).toBe(409);
    expect(await activeModelHash(env.DB, M1)).toBe(M1);
  });
});
