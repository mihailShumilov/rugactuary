export class BudgetExceeded extends Error {
  override name = "BudgetExceeded";
  constructor(
    readonly category: string,
    readonly scope: string,
  ) {
    super(`CoinGecko budget exceeded: ${category} (${scope})`);
  }
}

export class SchemaMismatch extends Error {
  override name = "SchemaMismatch";
  constructor(
    readonly endpoint: string,
    readonly rawKey: string | null,
  ) {
    super(`Response schema mismatch for ${endpoint}${rawKey ? ` (raw: ${rawKey})` : ""}`);
  }
}

export class AuthError extends Error {
  override name = "AuthError";
  constructor(readonly status = 401) {
    super(`CoinGecko rejected the API key (${status})`);
  }
}

/**
 * CoinGecko codes about the key, not the request (docs: errors and rate limits): 10002 missing key, 10005 endpoint not
 * on the plan, 10010 / 10011 wrong key type. An expired or downgraded key can answer with these under a status other
 * than 401.
 */
const KEY_ERROR_CODES = new Set([10002, 10005, 10010, 10011]);

export function isKeyRejection(status: number, body: string): boolean {
  if (status === 401) return true;
  if (status < 400 || status >= 500) return false;
  const code = /"error_code"\s*:\s*"?(\d+)/.exec(body)?.[1];
  return code !== undefined && KEY_ERROR_CODES.has(Number(code));
}

export class CoinGeckoHttpError extends Error {
  override name = "CoinGeckoHttpError";
  constructor(
    readonly endpoint: string,
    readonly status: number,
    readonly bodySnippet: string,
  ) {
    super(`CoinGecko ${endpoint} failed with HTTP ${status}`);
  }
}
