import { describe, expect, it } from "vitest";
import { EngineEnv, parseEnv } from "./index";

describe("EngineEnv", () => {
  it("applies defaults for an empty env", () => {
    const env = parseEnv(EngineEnv, {});
    expect(env.MODE).toBe("live");
    expect(env.CG_RPM_LIMIT).toBe(450);
    expect(env.CG_CREDIT_HARD_CAP).toBe(400_000);
  });

  it("does not leak secret values in errors", () => {
    expect(() => parseEnv(EngineEnv, { ADMIN_TOKEN: "short-secret" })).toThrow("Invalid environment: ADMIN_TOKEN");
    expect(() => parseEnv(EngineEnv, { ADMIN_TOKEN: "short-secret" })).not.toThrow(/short-secret/);
  });
});
