import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@proconnect/protocol": resolve(__dirname, "packages/protocol/src/index.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["packages/*/src/__tests__/**/*.test.ts", "apps/*/src/__tests__/**/*.test.ts"],
    testTimeout: 10000,
  },
});
