export class BudgetExceeded extends Error {
  override name = "BudgetExceeded";
  constructor(
    readonly category: string,
    readonly scope: "hard_cap" | "daily" | "category",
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
