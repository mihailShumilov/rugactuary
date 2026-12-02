/**
 * RFC 8785 JSON Canonicalization Scheme (BUILD_SPEC §9.1).
 * Keys sorted by UTF-16 code units; numbers in ECMAScript shortest form; strings escaped as JSON.stringify.
 * Non-finite numbers, undefined, functions, bigint and symbols are rejected (never silently dropped).
 */
export class JcsError extends Error {
  override name = "JcsError";
}

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export function canonicalize(value: unknown): string {
  return ser(value, "$");
}

export function canonicalBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(canonicalize(value));
}

function ser(v: unknown, path: string): string {
  if (v === null) return "null";
  switch (typeof v) {
    case "boolean":
      return v ? "true" : "false";
    case "number":
      if (!Number.isFinite(v)) throw new JcsError(`${path}: non-finite number`);
      return JSON.stringify(v); // ES Number::toString, -0 → "0"
    case "string":
      return JSON.stringify(v);
    case "object": {
      if (Array.isArray(v)) return `[${v.map((x, i) => ser(x, `${path}[${i}]`)).join(",")}]`;
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) throw new JcsError(`${path}: not a plain object`);
      const entries = Object.entries(v as Record<string, unknown>);
      for (const [k, x] of entries) if (x === undefined) throw new JcsError(`${path}.${k}: undefined`);
      entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)); // UTF-16 code unit order
      return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${ser(x, `${path}.${k}`)}`).join(",")}}`;
    }
    default:
      throw new JcsError(`${path}: unsupported type ${typeof v}`);
  }
}

/** Round every non-integer number to `dp` decimals (default 6) before hashing (BUILD_SPEC §9.1). */
export function roundFloats<T>(value: T, dp = 6): T {
  const f = 10 ** dp;
  const walk = (v: unknown): unknown => {
    if (typeof v === "number") {
      if (!Number.isFinite(v) || Number.isInteger(v)) return v;
      const r = Math.round(v * f) / f;
      return Object.is(r, -0) ? 0 : r;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}
