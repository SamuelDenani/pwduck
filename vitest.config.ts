import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/{src,test}/**/*.test.ts"],
    coverage: {
      include: ["packages/*/src/**/*.ts"],
      // The example app is not framework code and only runs in a browser: `pnpm e2e` tests it.
      exclude: ["packages/example/**"],
      thresholds: { lines: 80, functions: 80, branches: 80, statements: 80 },
    },
  },
});
