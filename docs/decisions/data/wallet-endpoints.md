# Wallet endpoints (walletBalances / walletTrades)

Date: 2026-12-04. Method: coingecko-docs pages (wallet-token-balances, wallet-trades) plus real calls through
packages/coingecko (category "probe"). Scripts: tools/probe/scripts/wallet-endpoints{,2,3}.ts.
Calls: 9 (megafilterPools 1, poolTrades 2, walletBalances 3, walletTrades 1, key 2). Ledger counts 1 credit per call = 9 credits.
The account `/key` counter did not move between two reads (cached/lagging), so per-call cost is not independently
confirmed; docs do not state it. Assume 1 credit per call.

## walletBalances
- Request: `GET /onchain/wallets/{address}/balances?networks=solana` (query param is `networks`, PLURAL, not `network`).
  Optional: `sort` (value_usd_desc default | value_usd_asc), `token_type` (native | non_native), `value_usd_min`,
  `reserve_in_usd_min`, `page` (default 1), `per_page` (1..100, default 50). Mixed VM families in `networks` return 400.
- Plan: Analyst/Lite/Pro/Enterprise. Latency: 0.7 s (2 holdings), 1.1 s (100 rows).
- No `include`; no pool address or dex in the response.
- Shape: `data.{id,type:"wallet_balance",attributes}`; attributes: `wallet_address`, `total_value_usd` (string),
  `total_holdings` (int, after filters, across all pages), `networks[{network,value_usd,holdings,last_updated_at}]`,
  `balances[]`. No `meta`/`links`.
- Per holding: `network` str, `address` str (mint; native SOL = `11111111111111111111111111111111`), `token_type`
  ("spl" | "native"), `name`, `symbol`, `decimals` int, `coingecko_coin_id` str|null, `balance_raw` str, `balance` str|null,
  `price_usd` str|null, `value_usd` str|null, `h24_price_change_percentage` str|null, `total_reserve_in_usd` str|null.
- Long-tail coverage: yes. A fresh pump.fun/PumpSwap token (QEPE, `...pump`, coingecko_coin_id null, reserve ~$51k) was
  priced. Native SOL is included as a holding. Large wallet: 4244 holdings, 100 returned per page (cap per_page=100);
  nullable price/value possible per docs (0 nulls in samples).
- Example (trimmed, trader wallet Ed8CkzhNCwmP8SsU9DdvPyD5fKRsjGVGgvBoCtqkin1X):
  `{"address":"9D45aLoVt6eVoRq7119kKp28Msg7AQh8E7T7VRZJpump","token_type":"spl","symbol":"QEPE","decimals":6,
  "coingecko_coin_id":null,"balance_raw":"2424542347","balance":"2424.542347","price_usd":"0.001932073237",
  "value_usd":"4.68439338061187","h24_price_change_percentage":"681.8324768837","total_reserve_in_usd":"51540.67"}`
  `{"address":"11111111111111111111111111111111","token_type":"native","symbol":"SOL","decimals":9,
  "balance_raw":"10000000","balance":"0.01","price_usd":"67.7209615125","value_usd":"0.677209615125"}`
- Caveat: values are priced from on-chain pools, so spoofed/dust tokens appear (large wallet's top row "ETH" at $17.35,
  mint HVsTZ..., $185M). Filter with `value_usd_min` and `reserve_in_usd_min` and our scope rules.

## walletTrades
- Request: `GET /onchain/networks/solana/wallets/{address}/trades` (path matches the client). Optional: `token`, `from`+`to`
  (both required together, window <= 30 d; default last 7 d), `include_anomalous`, `cursor` (meta.next_cursor), `per_page` (1..300, default 100).
- 0.45 s; 33 trades for the trader wallet, `meta.next_cursor: null`.
- Per trade: `id`, `type:"trade"`, attributes `pool_address`, `pool_dex`, `block_number`, `block_timestamp`, `tx_hash`,
  `tx_from_address`, `kind` (buy|sell), `from_token_address`, `to_token_address`, `from_token_amount`, `to_token_amount`,
  `price_from_in_usd`, `price_to_in_usd`, `price_from_in_currency_token`, `price_to_in_currency_token`, `volume_in_usd`,
  `is_anomalous` (all numerics are strings).
- It gives per-trade USD price of each leg and the pool address, so entry price per token and a mint->pool link are
  derivable for tokens the wallet traded within the window (max 30 d lookback per call).

## Verdict
- Wallet view CAN be built from walletBalances alone for mint + value_usd + price + reserve + 24h change (1 call per 100 holdings).
- It does NOT give a pool address, so the risk report needs a pool lookup per in-scope mint:
  `tokenTopPools` (`/onchain/networks/solana/tokens/{mint}/pools`) per mint, or `poolsMulti`/`tokenInfo`; or take
  pool_address from walletTrades when the wallet traded the token recently (free side effect, no extra per-mint call).
  Prefer our own D1 mint->pool map first (already-scored tokens), then tokenTopPools for misses; cap to top N holdings by
  value_usd after filtering (`value_usd_min`, `reserve_in_usd_min`, `token_type=non_native`).
- Optional "entry vs now" via walletTrades with `token=<mint>` (1 call per mint) — keep optional.

## Spec corrections
- BUILD_SPEC section 6.2 row `walletBalances`: change `?network=solana **[VERIFY params]**` to
  `?networks=solana` (plus optional `per_page<=100`, `page`, `sort`, `token_type`, `value_usd_min`, `reserve_in_usd_min`); remove the VERIFY tag.
- Section 10.3: replace "for each long-tail holding resolve its top pool" with the pool-lookup strategy above; note
  `value_usd` is a string and mint for native SOL is the system program id.
- packages/coingecko/src/endpoints.ts: `walletBalances` params updated from `network` to `networks` plus the optional filters (done in this session).
