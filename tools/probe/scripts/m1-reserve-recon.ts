// M1 item 6: reserve reconstruction from trade flows (k identified by regression of net quote flow on sqrt(price)).
// Compares to observed reserve_in_usd (poolsMulti). Writes derived numbers only.
import { createProbe } from "@rug-actuary/probe";
import { writeFileSync } from "node:fs";
const probe = createProbe();
const SOL = "So11111111111111111111111111111111111111112";
const [poolsJson, out] = [process.argv[2]!, process.argv[3]!];
const pools: { id: string; created: string; reserve: number }[] = JSON.parse(poolsJson);
const now = Math.floor(Date.now() / 1000);
const obs: Record<string, number> = {};
for (let i = 0; i < pools.length; i += 50) {
  const { data } = (await probe.call("poolsMulti", { addresses: pools.slice(i, i + 50).map((p) => p.id) } as any)) as any;
  for (const d of data.data) obs[d.attributes.address] = Number(d.attributes.reserve_in_usd);
}
const rows: any[] = [];
for (const p of pools) {
  const from = Math.floor(Date.parse(p.created) / 1000) - 60;
  let cursor: string | undefined, pages = 0; const tr: any[] = [];
  while (pages < 6) {
    const { data } = (await probe.call("poolTradesRange", { address: p.id, from, to: now, include_anomalous: true, per_page: 300, ...(cursor ? { cursor } : {}) } as any)) as any;
    pages++; tr.push(...(data.data ?? []).map((t: any) => t.attributes));
    cursor = data.meta?.next_cursor; if (!cursor || !(data.data ?? []).length) break;
  }
  if (cursor) { rows.push({ pool: p.id, skipped: "truncated" }); continue; }
  tr.sort((a, b) => a.block_number - b.block_number);
  const pts = tr.map((t) => {
    const buy = t.kind === "buy";
    const q = Number(buy ? t.from_token_amount : t.to_token_amount), b = Number(buy ? t.to_token_amount : t.from_token_amount);
    const ok = (buy ? t.from_token_address : t.to_token_address) === SOL;
    return { ok, flow: buy ? q : -q, p: q / b, qusd: Number(buy ? t.price_from_in_usd : t.price_to_in_usd) };
  }).filter((x) => x.ok && isFinite(x.p) && x.p > 0);
  if (pts.length < 10) { rows.push({ pool: p.id, skipped: "few_trades", n: pts.length }); continue; }
  const s1 = Math.sqrt(pts[0]!.p); let F = 0, num = 0, den = 0;
  for (let i = 1; i < pts.length; i++) { F += pts[i]!.flow; const d = Math.sqrt(pts[i]!.p) - s1; num += F * d; den += d * d; }
  const sqrtk = num / den; const last = pts[pts.length - 1]!;
  const yNow = sqrtk * Math.sqrt(last.p), y0 = sqrtk * s1;
  const rec = 2 * yNow * last.qusd;
  rows.push({ pool: p.id, created: p.created, pages, n: pts.length, obs: obs[p.id], rec, y0_sol: y0, sqrtk, err: (rec - obs[p.id]!) / obs[p.id]! });
}
writeFileSync(out, JSON.stringify(rows));
const ok = rows.filter((r) => r.err !== undefined);
const ae = ok.map((r) => Math.abs(r.err)).sort((a, b) => a - b);
console.log(JSON.stringify({ pools: pools.length, usable: ok.length, medAbsErr: ae[Math.floor(ae.length / 2)], p75: ae[Math.floor(ae.length * 0.75)], p90: ae[Math.floor(ae.length * 0.9)], skipped: rows.length - ok.length, spent: probe.spent() }));
