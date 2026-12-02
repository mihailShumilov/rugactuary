// M1 item 3a: pools-per-hour by age (1h windows) to detect index pruning of old/dead pools.
import { createProbe } from "@rug-actuary/probe";
const probe = createProbe();
const ages = (process.argv[2] ?? "2,12,24,48,96,168,336,720,1080").split(",").map(Number);
for (const dex of (process.argv[3] ?? "pumpswap,meteora-damm-v2").split(",")) {
  for (const a of ages) {
    let n = 0, ge1k = 0, ge10k = 0, lt1 = 0;
    for (let page = 1; page < 40; page++) {
      const { data } = (await probe.call("megafilterPools", { dexes: dex, sort: "pool_created_at_desc", pool_created_hour_min: a, pool_created_hour_max: a + 1, page } as any)) as any;
      const l = data.data ?? [];
      for (const p of l) { const r = Number(p.attributes.reserve_in_usd); n++; if (r >= 1000) ge1k++; if (r >= 10000) ge10k++; if (r < 1) lt1++; }
      if (l.length < 20) break;
    }
    console.log(JSON.stringify({ dex, age_h: a, n, ge1k, ge10k, lt1 }));
  }
}
