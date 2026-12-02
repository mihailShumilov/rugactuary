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
  constructor() {
    super("CoinGecko rejected the API key (401)");
  }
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
