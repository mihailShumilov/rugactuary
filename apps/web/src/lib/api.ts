import { ApiError, BatchList, StatusResponse, TrackRecord } from "@rug-actuary/core";
import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { z } from "zod";

export const Health = z.object({
  ok: z.boolean(),
  mode: z.enum(["live", "replay", "fixtures"]),
  /** Replay only: block time of the latest confirmed commit batch (the stored record ends there). */
  frozen_at: z.number().int().nullable().optional(),
});
export type Health = z.infer<typeof Health>;

/** HTTP error with the API's `{ error: { code, message } }` body when present. Message carries "(status)". */
export class ApiRequestError extends Error {
  override name = "ApiRequestError";
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(`${message} (${status})`);
  }
}

async function getJson<T>(path: string, schema: z.ZodType<T>): Promise<T> {
  const res = await fetch(path, { headers: { accept: "application/json" } });
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const err = ApiError.safeParse(body);
    throw new ApiRequestError(
      res.status,
      err.success ? err.data.error.code : "http_error",
      err.success ? err.data.error.message : "Request failed",
    );
  }
  return schema.parse(body);
}

export async function fetchHealth(): Promise<Health> {
  return getJson("/api/health", Health);
}

/** BUILD_SPEC §11.4: track record stays fresh for 5 minutes. */
export const trackRecordQuery = queryOptions({
  queryKey: ["track-record"],
  queryFn: () => getJson("/api/track-record", TrackRecord),
  staleTime: 5 * 60_000,
});

/** Ops page: never cached by the API (no-store), so refetch on a short interval only while the page is open. */
export const statusQuery = queryOptions({
  queryKey: ["status"],
  queryFn: () => getJson("/api/status", StatusResponse),
  staleTime: 30_000,
});

export const batchesQuery = infiniteQueryOptions({
  queryKey: ["batches"],
  queryFn: ({ pageParam }) =>
    getJson(`/api/batches?limit=20${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ""}`, BatchList),
  initialPageParam: null as string | null,
  getNextPageParam: (last) => last.next_cursor,
  staleTime: 60_000,
});
