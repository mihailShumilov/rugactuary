import { createProbe } from "../src/lib";
const probe = createProbe();
const tr = (await probe.call("poolTrades", { address: "HcnmUwDt3bFLAQSyBbkaw7rN72KGH1pd6UnjxYjGiqjN" })).data as any;
const cnt = new Map<string, number>();
for (const x of tr.data) cnt.set(x.attributes.tx_from_address, (cnt.get(x.attributes.tx_from_address) ?? 0) + 1);
const trader = [...cnt.entries()].sort((a, b) => b[1] - a[1])[0]![0];
console.log("trader", trader, cnt.get(trader));
const show = (b: any) => ({ keys: Object.keys(b), data: { id: b.data.id, type: b.data.type, attrKeys: Object.keys(b.data.attributes), total_value_usd: b.data.attributes.total_value_usd, total_holdings: b.data.attributes.total_holdings, networks: b.data.attributes.networks, n: b.data.attributes.balances.length, first: b.data.attributes.balances.slice(0, 3), nullPrice: b.data.attributes.balances.filter((x: any) => x.price_usd == null).length, types: [...new Set(b.data.attributes.balances.map((x: any) => x.token_type))] }, rest: Object.keys(b).filter(k=>k!=="data").map(k=>[k,b[k]]) });
for (const [label, address, extra] of [["trader", trader, {}], ["large", "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9", { per_page: 100 }]] as const) {
  const t = Date.now();
  const r = (await probe.call("walletBalances", { address, networks: "solana", ...extra })).data as any;
  console.log(label, address, Date.now() - t, "ms", JSON.stringify(show(r), null, 1));
}
const t = Date.now();
const w = (await probe.call("walletTrades", { address: trader })).data as any;
console.log("walletTrades", Date.now() - t, "ms", w.data.length, JSON.stringify(w.meta), JSON.stringify(w.data.slice(0, 1), null, 1), Object.keys(w));
