/**
 * OG images (BUILD_SPEC §11, §12): 1200×630 PNG share cards in the "Holo Sticker Drop" style, rendered in the
 * Worker with Satori (layout → SVG) and resvg (SVG → PNG). Data comes from the same token / latest APIs the SPA
 * uses (no extra source, no CoinGecko call), so a card never shows a number the page does not.
 *
 *   /og/t/:mint.png  token card: P(dead) for the primary head, max size for the default loss limit, receipt
 *   /og/home.png     home card: committed forecasts so far
 */

import { initWasm, Resvg } from "@resvg/resvg-wasm";
import resvgWasm from "@resvg/resvg-wasm/index_bg.wasm";
import {
  DEFAULT_MAX_LOSS_USD,
  ESTIMATE_LABEL,
  formatPctInt,
  formatUsd,
  HEAD_LABEL,
  LatestResponse,
  TokenReport,
} from "@rug-actuary/core";
import satori, { init as initSatori } from "satori/standalone";
import layoutWasm from "satori/yoga.wasm";
import bricolage400 from "./og/fonts/bricolage-400.bin";
import bricolage800 from "./og/fonts/bricolage-800.bin";
import dmMono500 from "./og/fonts/dm-mono-500.bin";

export const OG_W = 1200;
export const OG_H = 630;
/** Square variant for Blink icons (clients crop the icon to 1:1). */
export const OG_SQUARE = 1080;
export type OgSize = { w: number; h: number };
const WIDE: OgSize = { w: OG_W, h: OG_H };

// Design tokens (design-system skill). Raw hex is fine here: this is an image renderer, not a component.
const C = {
  bg: "#F4F0FF",
  ink: "#1B1035",
  muted: "#4A3D6B",
  surface: "#FFFFFF",
  lilac: "#CBB8FF",
  accent: "#A0FFC8",
  holo1: "#7CE7FF",
  holo2: "#FF8CDC",
  holo3: "#FFEC8C",
  pink: "#FF5FA8",
} as const;

// ---------- card content (pure, unit-tested) ----------

export type CardModel = {
  kicker: string;
  title: string;
  /** Big number (e.g. "74%") or null for a text-only card. */
  big: string | null;
  bigCaption: string;
  sticker: string | null;
  rows: Array<{ label: string; value: string }>;
  footnote: string;
};

const ATTRIBUTION = "Data provided by CoinGecko · On-chain data provided by GeckoTerminal · Not financial advice";

export const shortAddr = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

function riskWord(p: number): string {
  if (p >= 0.66) return "high rug risk";
  if (p >= 0.33) return "mid rug risk";
  return "lower rug risk";
}

export function tokenCard(report: TokenReport): CardModel {
  const title = `${shortAddr(report.mint)} · ${report.pool.dex} / ${report.pool.quote}`;
  if (report.status !== "ok") {
    return {
      kicker: "rug actuary",
      title,
      big: null,
      bigCaption: report.text,
      sticker: "no forecast",
      rows: [],
      footnote: ATTRIBUTION,
    };
  }
  const head = report.heads.find((x) => x.h === report.primary_h) ?? report.heads[0];
  const rows: CardModel["rows"] = [];
  const s = report.sizing;
  if (s.available && !s.stale) {
    rows.push({ label: `max size if you can lose ${formatUsd(s.tail_limit_usd)}`, value: formatUsd(s.s_star) });
    rows.push({
      label: "at that size: expected loss · if it dies",
      value: `${formatUsd(s.el_at_s_star)} · ${formatUsd(s.tail_at_s_star)}`,
    });
  } else rows.push({ label: "max size", value: s.available ? "stale estimate" : "not available" });
  rows.push({
    label: "receipts on Solana",
    value: report.receipt.tx_sig ? `committed · ${report.receipt.batch_id.slice(2, 18)}` : "pending commit",
  });
  const model = `${report.model.kind === "rates" ? "base-rate model" : report.model.kind} ${report.model.hash.slice(0, 8)}`;
  return {
    kicker: `${ESTIMATE_LABEL.toLowerCase()} · ${model}`,
    title,
    big: head ? formatPctInt(head.p_death) : null,
    bigCaption: head
      ? `chance it is ${HEAD_LABEL[head.h]}${head.placeholder ? " (placeholder head)" : ""}`
      : "no forecast",
    sticker: head ? riskWord(head.p_death) : null,
    rows,
    footnote: ATTRIBUTION,
  };
}

/** A mint we have never discovered (the token API answers 404). */
export function unknownCard(mint: string): CardModel {
  return {
    kicker: "rug actuary",
    title: shortAddr(mint),
    big: null,
    bigCaption: "not a token we track: we cover new PumpSwap and Meteora pools we discovered ourselves",
    sticker: "no forecast",
    rows: [],
    footnote: ATTRIBUTION,
  };
}

export function homeCard(latest: LatestResponse | null): CardModel {
  const n = latest?.totals.committed_forecasts ?? null;
  const b = latest?.totals.commit_batches ?? null;
  return {
    kicker: "rug actuary",
    title: "the probability it dies, and the most you should put in",
    big: n === null ? null : n.toLocaleString("en-US"),
    bigCaption: "forecasts written to Solana before their outcomes",
    sticker: "receipts on-chain",
    rows: [
      { label: "commit batches", value: b === null ? "—" : b.toLocaleString("en-US") },
      { label: "default loss limit", value: formatUsd(DEFAULT_MAX_LOSS_USD) },
    ],
    footnote: ATTRIBUTION,
  };
}

// ---------- rendering ----------

type Node = { type: string; props: { style?: Record<string, unknown>; children?: unknown } };
const el = (type: string, style: Record<string, unknown>, children?: unknown): Node => ({
  type,
  props: { style, ...(children === undefined ? {} : { children }) },
});

function layout(m: CardModel, size: OgSize): Node {
  const square = size.h >= size.w;
  const rows = m.rows.map((r) =>
    el(
      "div",
      {
        display: "flex",
        justifyContent: "space-between",
        fontSize: 26,
        padding: "10px 0",
        borderTop: `2px solid ${C.lilac}`,
      },
      [el("span", { color: C.lilac }, r.label), el("span", { fontFamily: "DM Mono", color: C.surface }, r.value)],
    ),
  );
  return el(
    "div",
    {
      width: size.w,
      height: size.h,
      display: "flex",
      flexDirection: "column",
      padding: 40,
      fontFamily: "Bricolage",
      color: C.ink,
      backgroundColor: C.bg,
      backgroundImage: `linear-gradient(120deg, ${C.holo1}, ${C.holo2} 45%, ${C.holo3} 80%, ${C.accent})`,
    },
    [
      el(
        "div",
        {
          display: "flex",
          flexDirection: "column",
          flexGrow: 1,
          backgroundColor: C.ink,
          color: C.surface,
          borderRadius: 32,
          border: `3px solid ${C.ink}`,
          boxShadow: `12px 12px 0 ${C.pink}`,
          padding: "36px 44px",
        },
        [
          el("div", { display: "flex", justifyContent: "space-between", alignItems: "center" }, [
            el("span", { fontFamily: "DM Mono", fontSize: 22, color: C.lilac }, m.kicker),
            m.sticker
              ? el(
                  "span",
                  {
                    fontSize: 26,
                    fontWeight: 800,
                    color: C.ink,
                    backgroundColor: C.holo3,
                    border: `3px solid ${C.ink}`,
                    borderRadius: 14,
                    padding: "6px 18px",
                    transform: "rotate(-3deg)",
                  },
                  m.sticker,
                )
              : el("span", {}, ""),
          ]),
          el("div", { fontSize: 34, fontWeight: 800, marginTop: 10 }, m.title),
          el(
            "div",
            square
              ? { display: "flex", flexDirection: "column", justifyContent: "center", marginTop: 6, flexGrow: 1 }
              : { display: "flex", alignItems: "flex-end", marginTop: 6, flexGrow: 1 },
            [
              m.big
                ? el(
                    "span",
                    {
                      fontSize: square ? 280 : 170,
                      fontWeight: 800,
                      lineHeight: 1,
                      letterSpacing: "-0.05em",
                      color: C.accent,
                    },
                    m.big,
                  )
                : el("span", {}, ""),
              el(
                "span",
                square
                  ? { fontSize: m.big ? 40 : 44, marginTop: 12, maxWidth: 900 }
                  : { fontSize: m.big ? 32 : 40, marginLeft: m.big ? 24 : 0, marginBottom: 22, maxWidth: 640 },
                m.bigCaption,
              ),
            ],
          ),
          el("div", { display: "flex", flexDirection: "column", marginTop: 8 }, rows),
        ],
      ),
      el("div", { fontSize: 18, marginTop: 14, color: C.ink, fontFamily: "DM Mono" }, m.footnote),
    ],
  );
}

let ready: Promise<void> | null = null;
function initOnce(): Promise<void> {
  if (ready) return ready;
  // resvg keeps its instance across a module reload (vite dev HMR): "Already initialized" is not a failure.
  const resvg = initWasm(resvgWasm).catch((e: unknown) => {
    if (!(e instanceof Error && e.message.includes("Already initialized"))) throw e;
  });
  ready = Promise.all([initSatori(layoutWasm), resvg]).then(() => undefined);
  ready.catch(() => {
    ready = null; // let the next request retry
  });
  return ready;
}

export async function renderPng(m: CardModel, size: OgSize = WIDE): Promise<Uint8Array> {
  await initOnce();
  const svg = await satori(layout(m, size) as unknown as Parameters<typeof satori>[0], {
    width: size.w,
    height: size.h,
    fonts: [
      { name: "Bricolage", data: bricolage400, weight: 400, style: "normal" },
      { name: "Bricolage", data: bricolage800, weight: 800, style: "normal" },
      { name: "DM Mono", data: dmMono500, weight: 500, style: "normal" },
    ],
  });
  return new Resvg(svg, { fitTo: { mode: "width", value: size.w } }).render().asPng();
}

export { LatestResponse, TokenReport };
