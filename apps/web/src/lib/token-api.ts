import { BuyableResponse, CohortsResponse, LatestResponse, SizeResponse, TokenReport } from "@rug-actuary/core";
import { queryOptions } from "@tanstack/react-query";
import type { z } from "zod";

/** HTTP failure with the API's `{ error: { code, message } }` body when there is one. */
export class ApiError extends Error {
  override name = "ApiError";
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function getJson<T>(url: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    let code = "http_error";
    let message = `Request failed (${res.status})`;
    try {
      const body = (await res.json()) as { error?: { code?: string; message?: string } };
      code = body.error?.code ?? code;
      message = body.error?.message ?? message;
    } catch {
      // not JSON: keep the generic message
    }
    throw new ApiError(res.status, code, message);
  }
  return schema.parse(await res.json());
}

/** Risk report staleTime 60 s (BUILD_SPEC §11.4); 4xx are not retried (main.tsx). */
export const tokenQuery = (mint: string) =>
  queryOptions({
    queryKey: ["token", mint],
    queryFn: () => getJson(`/api/token/${encodeURIComponent(mint)}`, TokenReport),
    staleTime: 60_000,
  });

/** T = max loss if it dies, B = optional average loss (null = not set). ADR 005 rev. 2. */
export const sizeQuery = (mint: string, maxLoss: number, avgLoss: number | null) =>
  queryOptions({
    queryKey: ["token-size", mint, maxLoss, avgLoss],
    queryFn: () =>
      getJson(
        `/api/token/${encodeURIComponent(mint)}/size?max_loss=${maxLoss}${avgLoss === null ? "" : `&avg_loss=${avgLoss}`}`,
        SizeResponse,
      ),
    staleTime: 30_000,
  });

export const cohortsQuery = () =>
  queryOptions({
    queryKey: ["cohorts"],
    queryFn: () => getJson("/api/cohorts", CohortsResponse),
    staleTime: 3_600_000,
  });

/** Home board; the Worker caches it for about 60 s, so the client treats it as fresh for the same time. */
export const latestQuery = queryOptions({
  queryKey: ["latest"],
  queryFn: () => getJson("/api/latest", LatestResponse),
  staleTime: 60_000,
});

/** "Buyable now" list (home page); cached like the board. */
export const buyableQuery = queryOptions({
  queryKey: ["buyable"],
  queryFn: () => getJson("/api/buyable", BuyableResponse),
  staleTime: 60_000,
});

export type OkReport = Extract<TokenReport, { status: "ok" }>;
export type CohortCurveData = NonNullable<OkReport["cohort"]["curve"]>;
