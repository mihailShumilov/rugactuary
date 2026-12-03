import { describe, expect, it } from "vitest";
import { shouldRetry } from "./retry";

describe("shouldRetry", () => {
  it("does not retry a 404 or any 4xx", () => {
    expect(shouldRetry(0, { status: 404 })).toBe(false);
    expect(shouldRetry(0, { status: 400 })).toBe(false);
  });
  it("retries 5xx and network errors twice", () => {
    expect(shouldRetry(0, { status: 503 })).toBe(true);
    expect(shouldRetry(1, new TypeError("Failed to fetch"))).toBe(true);
    expect(shouldRetry(2, { status: 503 })).toBe(false);
  });
  it("does not retry unknown errors", () => {
    expect(shouldRetry(0, new Error("schema"))).toBe(false);
  });
});
