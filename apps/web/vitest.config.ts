import { defineConfig } from "vitest/config";

// Unit tests only (pure Hono app, no Workers runtime). E2E lives in e2e/ (Playwright).
export default defineConfig({ test: { include: ["worker/**/*.test.ts", "src/**/*.test.{ts,tsx}"] } });
