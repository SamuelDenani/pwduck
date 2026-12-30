import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "packages",
  testMatch: "*/e2e/*.spec.ts",
  timeout: 90_000,
  workers: 1,
  reporter: "list",
});
