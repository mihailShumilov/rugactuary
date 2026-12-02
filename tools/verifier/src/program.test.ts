import { describe, expect, it } from "vitest";
import { buildProgram } from "./program";

describe("verifier CLI", () => {
  it("exposes the four commands from BUILD_SPEC §9.4", () => {
    expect(buildProgram().commands.map((c) => c.name())).toEqual(["batch", "proof", "outcomes", "all"]);
  });

  it("reports not_implemented as JSON", async () => {
    const lines: string[] = [];
    await buildProgram({ out: (l) => lines.push(l) }).parseAsync(["node", "cli", "--json", "batch", "c-1"]);
    expect(JSON.parse(lines[0] ?? "")).toEqual({ ok: false, error: "not_implemented", command: "batch" });
    process.exitCode = 0;
  });
});
