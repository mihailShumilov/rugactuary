/**
 * Wallet view (BUILD_SPEC §10.3): long-tail holdings of a wallet ranked by expected $ loss, with the loss if the
 * token dies next to it (BUILD_SPEC §16.2 rule 6). Pure: the Worker supplies the holdings (CoinGecko walletBalances via the
 * engine) and one token report per holding we track.
 */
import { z } from "zod";

const UnixSeconds = z.number().int().nonnegative();
const Head = z.union([z.literal(24), z.literal(72), z.literal(168)]);
const Address = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, "base58 address");
const Usd = z.number().nonnegative();

/** One wallet holding as the engine returns it (parsed from walletBalances; strings → numbers). */
export const WalletHolding = z.strictObject({
  mint: Address,
  symbol: z.string().max(64).nullable(),
  name: z.string().max(128).nullable(),
  value_usd: Usd.nullable(),
  price_usd: Usd.nullable(),
});
export type WalletHolding = z.infer<typeof WalletHolding>;

/** Engine RPC answer for one wallet (first page, non-native tokens, highest value first). */
export const WalletHoldingsResult = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    fetched_at: UnixSeconds,
    /** Holdings matching the filters across all pages; `holdings` is the first page. */
    total_holdings: z.number().int().nonnegative(),
    holdings: z.array(WalletHolding).max(100),
  }),
  z.strictObject({ ok: z.literal(false), reason: z.enum(["budget", "unavailable"]) }),
]);
export type WalletHoldingsResult = z.infer<typeof WalletHoldingsResult>;

export const WalletRow = z.strictObject({
  mint: Address,
  symbol: z.string().nullable(),
  value_usd: Usd.nullable(),
  status: z.enum(["ok", "out_of_scope", "no_forecast", "not_tracked"]),
  /** P(dead) of the token's loss head (status ok). */
  p_death: z.number().min(0).max(1).nullable(),
  /** Head the losses refer to (the model's loss head). */
  h: Head.nullable(),
  /** Expected $ loss of the holding over that head: value × el_frac. */
  el_usd: Usd.nullable(),
  /** $ loss if the token dies: value × lgd. */
  tail_usd: Usd.nullable(),
  /** Why there is no number, or a caveat on the number (e.g. base-rate model losses too low). */
  note: z.string().nullable(),
});
export type WalletRow = z.infer<typeof WalletRow>;

export const WalletResponse = z.strictObject({
  address: Address,
  generated_at: UnixSeconds,
  mode: z.enum(["live", "replay", "fixtures"]),
  /** Fixtures mode: holdings are invented from the demo tokens, not read from the chain. */
  synthetic: z.boolean(),
  fetched_at: UnixSeconds.nullable(),
  total_holdings: z.number().int().nonnegative(),
  /** Tracked holdings first (highest expected loss first), then the rest by value. */
  rows: z.array(WalletRow).max(100),
  totals: z.strictObject({
    tracked: z.number().int().nonnegative(),
    tracked_value_usd: Usd,
    el_usd: Usd,
    tail_usd: Usd,
  }),
  label: z.literal("Rug Actuary estimate"),
  attribution: z.string(),
});
export type WalletResponse = z.infer<typeof WalletResponse>;

export const WALLET_ATTRIBUTION =
  "Wallet holdings and prices: data provided by CoinGecko (GeckoTerminal on-chain data).";

/** The parts of a TokenReport the wallet view reads (a TokenReport is assignable to it). */
export type WalletReportInput =
  | {
      status: "ok";
      model: { loss_head: 24 | 72 | 168 };
      heads: ReadonlyArray<{ h: 24 | 72 | 168; p_death: number; placeholder: string | null }>;
      losses: { el_frac: number; lgd: number; caveat?: string | undefined };
    }
  | { status: "out_of_scope" | "no_forecast"; text: string };

/** One row from a holding and (if we track the token) its report. */
export function walletRow(holding: WalletHolding, report: WalletReportInput | null): WalletRow {
  const base = { mint: holding.mint, symbol: holding.symbol, value_usd: holding.value_usd };
  if (report === null)
    return {
      ...base,
      status: "not_tracked",
      p_death: null,
      h: null,
      el_usd: null,
      tail_usd: null,
      note: "not a pool we discovered: no forecast",
    };
  if (report.status !== "ok")
    return { ...base, status: report.status, p_death: null, h: null, el_usd: null, tail_usd: null, note: report.text };
  const h = report.model.loss_head;
  const head = report.heads.find((x) => x.h === h);
  const v = holding.value_usd;
  return {
    ...base,
    status: "ok",
    p_death: head?.p_death ?? null,
    h,
    el_usd: v === null ? null : round2(v * report.losses.el_frac),
    tail_usd: v === null ? null : round2(v * report.losses.lgd),
    note: report.losses.caveat ?? head?.placeholder ?? null,
  };
}

const round2 = (x: number) => Math.round(x * 100) / 100;

/** Rows in display order and their totals (tracked rows with a value only). */
export function walletSummary(rows: readonly WalletRow[]): { rows: WalletRow[]; totals: WalletResponse["totals"] } {
  const tracked = rows.filter((r) => r.status === "ok");
  const rest = rows.filter((r) => r.status !== "ok");
  tracked.sort((a, b) => (b.el_usd ?? -1) - (a.el_usd ?? -1) || (b.value_usd ?? 0) - (a.value_usd ?? 0));
  rest.sort((a, b) => (b.value_usd ?? 0) - (a.value_usd ?? 0));
  const sum = (f: (r: WalletRow) => number | null) => round2(tracked.reduce((s, r) => s + (f(r) ?? 0), 0));
  return {
    rows: [...tracked, ...rest],
    totals: {
      tracked: tracked.length,
      tracked_value_usd: sum((r) => r.value_usd),
      el_usd: sum((r) => r.el_usd),
      tail_usd: sum((r) => r.tail_usd),
    },
  };
}
