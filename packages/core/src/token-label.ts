/**
 * Token name/symbol for display. Both are set by whoever deployed the token, so they are untrusted text: strip
 * control and format characters (bidi overrides, zero-width) and invisible fillers, keep at most two combining marks
 * in a row, collapse whitespace, drop a leading "$" (the UI adds one), cap the length in UTF-16 units (what zod's
 * `.max` counts, so an astral-heavy label can never fail an API schema). Never a model input. Returns null when no
 * letter, digit or symbol is left. Always shown next to the mint: homoglyphs are not folded.
 */
export const TOKEN_SYMBOL_MAX = 16;
export const TOKEN_NAME_MAX = 48;

export function cleanTokenLabel(raw: unknown, max: number): string | null {
  if (typeof raw !== "string") return null;
  const s = raw
    .normalize("NFKC")
    .replace(/\s+/gu, " ")
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}ᅟᅠ⠀ㅤﾠ]/gu, "")
    .replace(/(\p{M}{2})\p{M}+/gu, "$1")
    .replace(/ {2,}/g, " ")
    .trim()
    .replace(/^\$+\s*/u, "");
  if (!/[\p{L}\p{N}\p{S}]/u.test(s)) return null;
  if (s.length <= max) return s;
  let out = "";
  for (const cp of s) {
    if (out.length + cp.length > max - 1) break;
    out += cp;
  }
  return `${out.trimEnd()}…`;
}

export type TokenLabel = { name: string | null; symbol: string | null };

/**
 * `{ address → label }` from a GeckoTerminal JSON:API `included` array (type "token"). Entries without a usable
 * address or label are skipped; odd shapes never throw.
 */
export function tokenLabelsFromIncluded(included: unknown): Map<string, TokenLabel> {
  const out = new Map<string, TokenLabel>();
  if (!Array.isArray(included)) return out;
  for (const it of included) {
    if (typeof it !== "object" || it === null) continue;
    const { type, attributes } = it as { type?: unknown; attributes?: unknown };
    if (type !== "token" || typeof attributes !== "object" || attributes === null) continue;
    const a = attributes as { address?: unknown; name?: unknown; symbol?: unknown };
    if (typeof a.address !== "string" || a.address.length === 0) continue;
    const label = {
      name: cleanTokenLabel(a.name, TOKEN_NAME_MAX),
      symbol: cleanTokenLabel(a.symbol, TOKEN_SYMBOL_MAX),
    };
    if (label.name !== null || label.symbol !== null) out.set(a.address, label);
  }
  return out;
}
