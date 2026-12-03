import { defineConfig } from "@playwright/test";

/**
 * End-to-end specs against an already running stack (web + API + worker +
 * Postgres + Redis + Mailpit), e.g. the docker compose dev stack.
 *
 *   E2E_BASE_URL     web origin            (default http://localhost:3000)
 *   E2E_MAILPIT_URL  Mailpit HTTP API      (default http://localhost:8025)
 *   E2E_ADMIN_EMAIL / E2E_ADMIN_PASSWORD   an operator account (ADMIN_EMAILS)
 *                                          for the admin spec; skipped if unset
 *
 * Run: pnpm --filter @layerflow/web test:e2e:stack
 *
 * Unlike playwright.config.ts this starts no server: it tests what is running.
 */
export default defineConfig({
  testDir: "./e2e/stack",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 20_000 },
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [["line"], ["html", { open: "never" }]] : [["list"]],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://localhost:3000",
    trace: "retain-on-failure",
  },
});
