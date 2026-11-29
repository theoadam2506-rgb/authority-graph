import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    globals: false,
    watch: false,
    // Measures (and, with PG_PEAK_LIMIT, gates) the peak number of connections to the test database; inert when the variable is unset.
    globalSetup: ["tests/support/pgConnectionPeak.ts"],
  },
});
