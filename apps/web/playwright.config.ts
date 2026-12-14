import { defineConfig } from "@playwright/test";

/**
 * End-to-end tests against a running stack: see e2e/README.md. They are not started by
 * `pnpm test` because they need the web app, processor, PostgreSQL, Redis and storage running.
 */
export default defineConfig({
  testDir: "./e2e",
  testMatch: /.*\.spec\.ts/,
  timeout: 180_000,
  expect: { timeout: 15_000 },
  workers: 1,
  fullyParallel: false,
  retries: 0,
  reporter: [["list"]],
  outputDir: "test-results",
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://localhost:3000",
    channel: "chromium",
    trace: "off",
  },
});
