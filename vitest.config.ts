import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["./tests/globalSetup.ts"],
    env: { DATABASE_URL: "file:./test.db" },
    // One SQLite file shared by all test files, so run them one at a time.
    fileParallelism: false,
    testTimeout: 20_000,
  },
});
