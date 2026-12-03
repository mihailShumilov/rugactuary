/**
 * TanStack Query retry policy: retry network failures and server errors (status ≥ 500) twice. A 4xx is an answer
 * (an unknown token, a bad address), so it is shown at once instead of after two retries.
 */
export function shouldRetry(failures: number, err: unknown): boolean {
  if (failures >= 2) return false;
  if (err instanceof TypeError) return true; // fetch network failure
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 500;
}
