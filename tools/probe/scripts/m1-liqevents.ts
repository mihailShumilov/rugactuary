// M1 items 6/7 helper: liquidity events per pool (all pages, per_page=50, cap 6 pages).
import { createProbe } from "@rug-actuary/probe";
import { writeFileSync } from "node:fs";
const probe = createProbe();
const [poolsJson, out] = [process.argv[2]!, process.argv[3]!];
const pools: { id: string; created: string; label?: string }[] = JSON.parse(poolsJson);
const res: any[] = [];
for (const p of pools) {
  let cursor: string | undefined, pages = 0; const ev: any[] = [];
  while (pages < 6) {
    const { data } = (await probe.call("liquidityEvents", { address: p.id, per_page: 50, ...(cursor ? { cursor } : {}) } as any)) as any;
    pages++; ev.push(...(data.data ?? []));
    cursor = data.meta?.next_cursor; if (!cursor || !(data.data ?? []).length) break;
  }
  const kinds: Record<string, number> = {};
  for (const e of ev) kinds[e.attributes.kind] = (kinds[e.attributes.kind] ?? 0) + 1;
  const ts = ev.map((e) => Date.parse(e.attributes.block_timestamp ?? e.attributes.block_time ?? 0)).sort();
  const r = { pool: p.id, label: p.label, created: p.created, pages, n: ev.length, kinds, first_after_created_min: ts.length ? Math.round((ts[0] - Date.parse(p.created)) / 60000) : null, sampleAttrKeys: ev[0] ? Object.keys(ev[0].attributes) : [], sample: ev.length ? ev[ev.length - 1].attributes : null };
  res.push(r);
  console.log(JSON.stringify({ ...r, sample: undefined, pool: p.id.slice(0, 6) }));
}
writeFileSync(out, JSON.stringify(res));
