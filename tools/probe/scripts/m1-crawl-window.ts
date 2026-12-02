// M1 item 2: crawl a creation-age window on one dex; store compact rows (no raw dumps).
import { createProbe } from "@rug-actuary/probe";
import { writeFileSync } from "node:fs";

const [dex, minH, maxH, out, maxPages = "400", sort = "pool_created_at_desc"] = process.argv.slice(2);
const probe = createProbe();
const rows: any[] = [];
let pages = 0;
for (let page = 1; page <= Number(maxPages); page++) {
  const { data } = (await probe.call("megafilterPools", {
    dexes: dex, sort, pool_created_hour_min: Number(minH), pool_created_hour_max: Number(maxH),
    include: "base_token,quote_token", page,
  } as any)) as any;
  const list = data.data ?? [];
  pages++;
  for (const p of list) {
    const a = p.attributes;
    rows.push({
      id: a.address, created: a.pool_created_at, reserve: Number(a.reserve_in_usd),
      v24: Number(a.volume_usd?.h24), tx24: (a.transactions?.h24?.buys ?? 0) + (a.transactions?.h24?.sells ?? 0),
      base: p.relationships.base_token.data.id.replace("solana_", ""),
      quote: p.relationships.quote_token.data.id.replace("solana_", ""),
    });
  }
  if (list.length < 20) break;
}
writeFileSync(out, JSON.stringify(rows));
console.log(JSON.stringify({ dex, pages, rows: rows.length }));
