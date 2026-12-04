import { createProbe } from "../src/lib";
const probe = createProbe();
const t = Date.now();
const mf = (await probe.call("megafilterPools", { dexes: "pumpswap", sort: "h24_tx_count_desc", pool_created_hour_max: 24, h24_volume_usd_min: 5000 } as never)).data as any;
const pool = mf.data[0];
console.log("pool", pool.attributes.address, pool.attributes.name, mf.data.length, Date.now() - t, "ms");
const tr = (await probe.call("poolTrades", { address: pool.attributes.address })).data as any;
const wallets = [...new Set(tr.data.map((x: any) => x.attributes.tx_from_address))];
console.log("trades", tr.data.length, "wallets", wallets.length, wallets.slice(0, 3));
