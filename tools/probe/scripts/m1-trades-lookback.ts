// M1 item 4: trades/range lookback for ~45d-old PumpSwap pools, [created, created+72h], paged.
import { createProbe } from "@rug-actuary/probe";
const probe = createProbe();
const pools: { id: string; created: string; tx24: number }[] = JSON.parse(process.argv[2]!);
const MAXP = Number(process.argv[3] ?? 12);
for (const p of pools) {
  const from = Math.floor(Date.parse(p.created) / 1000);
  const to = from + 72 * 3600;
  let cursor: string | undefined, pages = 0, n = 0, anom = 0, minT = Infinity, maxT = 0;
  const kinds = new Set<string>(); const fields = new Set<string>(); const traders = new Set<string>();
  let hasVol = 0, hasFrom = 0, capped = false;
  while (true) {
    const { data } = (await probe.call("poolTradesRange", { address: p.id, from, to, include_anomalous: true, per_page: 300, ...(cursor ? { cursor } : {}) } as any)) as any;
    pages++;
    for (const t of data.data ?? []) {
      const a = t.attributes; n++;
      if (a.is_anomalous) anom++;
      kinds.add(a.kind); Object.keys(a).forEach((k) => fields.add(k));
      if (a.volume_in_usd != null) hasVol++; if (a.tx_from_address) { hasFrom++; traders.add(a.tx_from_address); }
      const ts = Date.parse(a.block_timestamp) / 1000; minT = Math.min(minT, ts); maxT = Math.max(maxT, ts);
    }
    cursor = data.meta?.next_cursor;
    if (!cursor || (data.data ?? []).length === 0) break;
    if (pages >= MAXP) { capped = true; break; }
  }
  console.log(JSON.stringify({ pool: p.id.slice(0, 6), tx24_now: p.tx24, pages, n, capped, first_trade_after_created_s: n ? minT - from : null, last_trade_after_created_h: n ? +((maxT - from) / 3600).toFixed(1) : null, anom, kinds: [...kinds], uniq: traders.size, hasVol, hasFrom, fields: n ? [...fields].length : 0 }));
}
console.log("spent", probe.spent());
