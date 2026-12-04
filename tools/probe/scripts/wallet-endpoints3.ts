import { createProbe } from "../src/lib";
const probe = createProbe();
const k = async () => (await probe.call("key", {})).data as any;
const a = await k();
console.log("keys", JSON.stringify(Object.keys(a)), JSON.stringify(a).replace(/"(api_key|key)":"[^"]*"/g, '"$1":"<redacted>"').slice(0, 700));
await probe.call("walletBalances", { address: "Ed8CkzhNCwmP8SsU9DdvPyD5fKRsjGVGgvBoCtqkin1X", networks: "solana" });
const b = await k();
console.log("after1", JSON.stringify(b).replace(/"(api_key|key)":"[^"]*"/g, '"$1":"<redacted>"').slice(0, 700));
