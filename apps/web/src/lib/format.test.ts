import { describe, expect, it } from "vitest";
import { reliabilityTakeaway } from "../components/reliability-diagram";
import { fmtDeltaEstimate, fmtInterval } from "./format";

describe("track-record formatting", () => {
  it("an all-zero paired difference reads 'no difference yet'; others keep sign and CI", () => {
    expect(fmtDeltaEstimate({ value: 0, lo: 0, hi: 0 })).toBe("no difference yet (0.000)");
    expect(fmtDeltaEstimate({ value: 0, lo: null, hi: null })).toBe("no difference yet (0.000)");
    expect(fmtDeltaEstimate({ value: 0, lo: -0.01, hi: 0.01 })).toBe("0.000 (95% CI −0.010 to +0.010)");
    expect(fmtDeltaEstimate({ value: -0.012, lo: -0.02, hi: -0.004 })).toBe("−0.012 (95% CI −0.020 to −0.004)");
    expect(fmtDeltaEstimate(null)).toBe("—");
    expect(fmtInterval({ lo: 0.1, hi: 0.25 })).toBe("0.100 to 0.250");
  });

  it("the reliability takeaway is computed from the bins", () => {
    const bin = (p: number, y: number) => ({ n: 10, mean_p: p, mean_y: y, lo: null, hi: null });
    expect(reliabilityTakeaway([bin(0.1, 0.05), bin(0.5, 0.4), bin(0.9, 0.95)], 0.0667)).toBe(
      "On average the stated probability was 6.7 percentage points from the observed death rate; the stated probability was above the observed death rate in 2 of 3 bins.",
    );
    expect(reliabilityTakeaway([bin(0.1, 0.2), bin(0.5, 0.4)], 0.1)).toMatch(/as many bins as it was below/);
  });
});
