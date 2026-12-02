// M1 item 5: hour candles [created, created+10d] for dead pools, with/without include_empty_intervals.
import { createProbe } from "@rug-actuary/probe";
const probe = createProbe();
const pools: { id: string; created: string }[] = JSON.parse(process.argv[2]!);
for (const p of pools) {
  const c = Math.floor(Date.parse(p.created) / 1000);
  const before = c + 10 * 86400;
  for (const empty of [false, true]) {
    const { data } = (await probe.call("poolOhlcv", { address: p.id, timeframe: "hour", aggregate: 1, before_timestamp: before, limit: 1000, currency: "usd", include_empty_intervals: empty } as any)) as any;
    const list: number[][] = data.data.attributes.ohlcv_list;
    const ts = list.map((r) => r[0]).sort((a, b) => a - b);
    let gaps = 0; for (let i = 1; i < ts.length; i++) if (ts[i] - ts[i - 1] !== 3600) gaps += (ts[i] - ts[i - 1]) / 3600 - 1;
    const zeroVol = list.filter((r) => r[5] === 0).length;
    console.log(JSON.stringify({ pool: p.id.slice(0, 6), empty, n: list.length, first_h_after_created: ts.length ? +((ts[0] - c) / 3600).toFixed(2) : null, last_h_after_created: ts.length ? +((ts[ts.length - 1] - c) / 3600).toFixed(2) : null, missing_hours_inside: gaps, zeroVol, keys: Object.keys(data), metaKeys: Object.keys(data.meta ?? {}) }));
  }
}
