/**
 * pnpm probe usage                 # credits used by probes (ledger) + /key account usage (1 call)
 * pnpm probe ledger                # credits used by probes, from the ledger only (0 calls)
 * pnpm probe call <fn> '<json>'    # one call, prints a structural summary, saves raw to .probe/raw
 * pnpm probe fns                   # list endpoint fn names
 */
import { ENDPOINT_NAMES, type EndpointName } from "@rug-actuary/coingecko";
import { createProbe, creditsUsed, summarize } from "./lib";

const [cmd, ...rest] = process.argv.slice(2);

async function main(): Promise<void> {
  switch (cmd) {
    case "fns":
      console.log(ENDPOINT_NAMES.join("\n"));
      return;
    case "ledger":
      console.log(JSON.stringify({ probe_credits_used: creditsUsed() }));
      return;
    case "usage": {
      const probe = createProbe();
      const { data } = await probe.call("key", {});
      console.log(JSON.stringify({ probe_credits_used: creditsUsed(), account: data }, null, 2));
      return;
    }
    case "call": {
      const [fn, json] = rest;
      if (!fn || !ENDPOINT_NAMES.includes(fn as EndpointName))
        throw new Error(`Unknown fn "${fn}". See: pnpm probe fns`);
      const probe = createProbe();
      const { data, rawKey } = await probe.call(fn as EndpointName, JSON.parse(json ?? "{}"));
      console.log(JSON.stringify({ rawKey: rawKey ? `.probe/${rawKey}` : null, ...summarize(data) }, null, 2));
      return;
    }
    default:
      console.log("usage: pnpm probe {fns|ledger|usage|call <fn> '<json params>'}  ·  pnpm probe:run <script.ts>");
  }
}

main().catch((err: Error) => {
  console.error(`${err.name}: ${err.message}`);
  process.exitCode = 1;
});
