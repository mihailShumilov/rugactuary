declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    /** Set in vitest.config.ts bindings; declared here because CI generates types without local secrets. */
    ADMIN_TOKEN: string;
  }
}
