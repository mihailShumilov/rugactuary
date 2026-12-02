/**
 * Scope check (protocol P1 §2 items 1–7). Pure: no I/O.
 *
 * A decision point is in scope only when every item holds at t0. Items are checked in protocol order and the
 * first failing item is the reason, so a given input always maps to the same reason.
 */

export const SCOPE_DEXES = ["pumpswap", "meteora-damm-v2"] as const;
export type ScopeDex = (typeof SCOPE_DEXES)[number];
export type QuoteKind = "SOL" | "USDC" | "RWA_STOCK" | "OTHER";

export const WSOL_MINT = "So11111111111111111111111111111111111111112";
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export const MIN_AGE_H = 1;
export const MAX_AGE_H = 7 * 24;
/** Item 4: ≥ 20 trades (anomalous included) with block_timestamp in (t0 − 6 h, t0]. */
export const MIN_TRADES_6H = 20;
/** Item 5: observed reserve_in_usd at t0 ≥ $25,000. */
export const MIN_RESERVE_USD = 25_000;

/**
 * Item 6: majors denylist (base mints that are never long-tail tokens). Includes the quote assets themselves,
 * so a reversed pool (base = wSOL/USDC) is out of scope.
 */
export const MAJORS_DENYLIST: ReadonlyMap<string, string> = new Map([
  [WSOL_MINT, "SOL"],
  [USDC_MINT, "USDC"],
  ["Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", "USDT"],
  ["JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", "JUP"],
  ["DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", "BONK"],
  ["EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", "WIF"],
  ["mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So", "mSOL"],
  ["J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn", "jitoSOL"],
  ["bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1", "bSOL"],
  ["jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v", "jupSOL"],
  ["2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo", "PYUSD"],
  ["USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA", "USDS"],
  ["4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R", "RAY"],
  ["HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3", "PYTH"],
  ["jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL", "JTO"],
  ["85VBFQZC9TZkfaptBWjvUw7YbZjy52A6mjtPGjstQAmQ", "W"],
  ["orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE", "ORCA"],
  ["6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN", "TRUMP"],
  ["7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr", "POPCAT"],
  ["9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump", "FARTCOIN"],
  ["cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij", "cbBTC"],
  ["3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh", "WBTC"],
  ["7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs", "WETH"],
  ["METAewgxyPbgwsseH8T16a39CQ5VyVxZi9zXiDPY18m", "MPLX"],
  ["rndrizKT3MK1iimdxRdWabcF7Zg7AR5T4nud4EkHBof", "RENDER"],
  ["HeLp6NuQkmYB4pYWo2zYs22mESHXPQYzXbB8n4V98jwC", "AI16Z"],
  ["2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv", "PENGU"],
]);

export function isMajor(mint: string): boolean {
  return MAJORS_DENYLIST.has(mint);
}

/** Quote kind from the quote mint (wSOL / USDC by address) and the megafilter `rwa_stock` preset membership. */
export function quoteKindOf(quoteMint: string, inRwaStockPreset: boolean): QuoteKind {
  if (quoteMint === WSOL_MINT) return "SOL";
  if (quoteMint === USDC_MINT) return "USDC";
  return inRwaStockPreset ? "RWA_STOCK" : "OTHER";
}

export type ScopeReason = "dex" | "quote" | "age" | "activity" | "reserve" | "major" | "no_price";

export type ScopeInput = {
  dex: string;
  quote: QuoteKind;
  baseMint: string;
  createdAt: number;
  t0: number;
  /** Trades (anomalous included) with block_timestamp in (t0 − 6 h, t0]. */
  trades6h: number;
  /** Observed reserve_in_usd at t0, null if absent or non-numeric. */
  reserveT0: number | null;
  /** price_t0 (§3), null if no non-anomalous trade at or before t0. */
  priceT0: number | null;
};

export type ScopeResult = { inScope: true; reason: null } | { inScope: false; reason: ScopeReason };

export function isScopeDex(dex: string): dex is ScopeDex {
  return (SCOPE_DEXES as readonly string[]).includes(dex);
}

export function checkScope(x: ScopeInput): ScopeResult {
  const out = (reason: ScopeReason): ScopeResult => ({ inScope: false, reason });
  if (!isScopeDex(x.dex)) return out("dex"); // item 1
  if (x.quote === "OTHER") return out("quote"); // item 2
  const ageH = (x.t0 - x.createdAt) / 3600;
  if (!(ageH >= MIN_AGE_H && ageH <= MAX_AGE_H)) return out("age"); // item 3
  if (!(x.trades6h >= MIN_TRADES_6H)) return out("activity"); // item 4
  if (x.reserveT0 === null || !(x.reserveT0 >= MIN_RESERVE_USD)) return out("reserve"); // item 5
  if (isMajor(x.baseMint)) return out("major"); // item 6
  if (x.priceT0 === null || !(x.priceT0 > 0)) return out("no_price"); // item 7
  return { inScope: true, reason: null };
}
