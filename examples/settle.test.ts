import { describe, expect, it } from "vitest";
import { settle } from "./settle";

describe("settle", () => {
  it("maps outcome records to market sides", () => {
    expect(settle({ status: "dead", died: true })).toBe("YES");
    expect(settle({ status: "alive", died: false })).toBe("NO");
    expect(settle({ status: "unresolvable", died: null })).toBe("VOID");
  });
});
