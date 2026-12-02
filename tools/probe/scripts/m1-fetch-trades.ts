// Fetch all trades since creation for given pools (<=6 pages) + observed reserve; cache compact trades to a local scratch file.
import { createProbe } from "@rug-actuary/probe";
import { writeFileSync } from "node:fs";
const probe = createProbe();
const [poolsJson, out] = [process.argv[2]!, process.argv[3]!];
const pools: { id: string; created: string; reserve: number }[] = JSON.parse(poolsJson);
const now = Math.floor(Date.now() / 1000);
const obs: Record<string, any> = {};
for (let i = 0; i < pools.length; i += 50) {
  const { data } = (await probe.call("poolsMulti", { addresses: pools.slice(i, i + 50).map((p) => p.id) } as any)) as any;
  for (const d of data.data) obs[d.attributes.address] = { reserve: Number(d.attributes.reserve_in_usd), base_price_quote: d.attributes.base_token_price_quote_token, quote_usd: d.attributes.quote_token_price_usd };
}
const res: any[] = [];
for (const p of pools) {
  const from = Math.floor(Date.parse(p.created) / 1000) - 60;
  let cursor: string | undefined, pages = 0; const tr: any[] = [];
  while (pages < 6) {
    const { data } = (await probe.call("poolTradesRange", { address: p.id, from, to: now, include_anomalous: true, per_page: 300, ...(cursor ? { cursor } : {}) } as any)) as any;
    pages++; tr.push(...(data.data ?? []).map((t: any) => { const a = t.attributes; return { bn: a.block_number, ts: a.block_timestamp, k: a.kind, fa: a.from_token_address, ta: a.to_token_address, fm: a.from_token_amount, tm: a.to_token_amount, pf: a.price_from_in_usd, pt: a.price_to_in_usd, an: a.is_anomalous, tx: a.tx_hash }; }));
    cursor = data.meta?.next_cursor; if (!cursor || !(data.data ?? []).length) break;
  }
  res.push({ ...p, obs: obs[p.id], trunc: !!cursor, trades: tr });
}
writeFileSync(out, JSON.stringify(res));
console.log("spent", probe.spent());
