/**
 * Call the deployed engine's admin API without printing the token.
 *   pnpm probe:run tools/probe/scripts/admin-call.ts <GET|POST> <path> [json-body]
 * Reads ADMIN_TOKEN and ENGINE_URL (default https://rug-actuary-engine.mschumilow.workers.dev) from env.
 */
const [method = "GET", path = "/", body] = process.argv.slice(2);
const token = process.env.ADMIN_TOKEN;
if (!token) throw new Error("ADMIN_TOKEN is not set in env");
const base = process.env.ENGINE_URL ?? "https://rug-actuary-engine.mschumilow.workers.dev";
const res = await fetch(new URL(path, base), {
  method,
  headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
  ...(body ? { body } : {}),
});
console.log(res.status, (await res.text()).replaceAll(token, "[redacted]").slice(0, 4000));
