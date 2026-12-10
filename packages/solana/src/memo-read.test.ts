import { SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, SolanaError } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { isRateLimited, withRateLimitRetry } from "./memo-read";

const httpError = (statusCode: number) =>
  new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, {
    headers: new Headers(),
    message: "x",
    statusCode,
  });

describe("withRateLimitRetry", () => {
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
  };
  const payload = { payload: {}, signal: undefined } as never;

  it("retries 429 with backoff and returns the eventual result", async () => {
    sleeps.length = 0;
    let calls = 0;
    const t = withRateLimitRetry(
      (async () => {
        calls++;
        if (calls < 3) throw httpError(429);
        return { ok: true };
      }) as never,
      { sleep, baseMs: 100 },
    );
    await expect(t(payload)).resolves.toEqual({ ok: true });
    expect(calls).toBe(3);
    expect(sleeps).toEqual([100, 200]);
  });

  it("does not retry other errors", async () => {
    let calls = 0;
    const t = withRateLimitRetry(
      (async () => {
        calls++;
        throw httpError(500);
      }) as never,
      { sleep },
    );
    await expect(t(payload)).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it("gives up after the retry budget", async () => {
    let calls = 0;
    const t = withRateLimitRetry(
      (async () => {
        calls++;
        throw httpError(429);
      }) as never,
      { sleep, retries: 2 },
    );
    await expect(t(payload)).rejects.toSatisfy(isRateLimited);
    expect(calls).toBe(3);
  });
});
