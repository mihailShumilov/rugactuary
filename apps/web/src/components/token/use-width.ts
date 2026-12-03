import { useLayoutEffect, useRef, useState } from "react";

/**
 * Pixel width of a container, so an SVG can be drawn at 1 unit = 1 CSS px and keep real 12 px text on a 375 px
 * screen (a scaled-down fixed viewBox would shrink the text). Set through SVG attributes, not inline style, so the
 * strict CSP is untouched.
 */
export function useWidth<T extends HTMLElement>(fallback = 640): [React.RefObject<T | null>, number] {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState(fallback);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setWidth(Math.max(240, Math.floor(el.getBoundingClientRect().width)));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

/** Indices of `n` ticks thinned to at most `max`, always keeping the last one. */
export function thinTicks(n: number, max: number): number[] {
  const step = Math.max(1, Math.ceil(n / Math.max(1, max)));
  const out: number[] = [];
  for (let i = n - 1; i >= 0; i -= step) out.unshift(i);
  return out;
}
