import { defineConfig, devices } from "@playwright/test";
import {
  E2E_CLOCK_FILE,
  E2E_CRON_SECRET,
  E2E_FIXTURE_ORIGIN,
  E2E_MAILBOX_FILE,
  E2E_STATE_FILE,
  E2E_SCRAPER_SECRET,
  E2E_WEB_ORIGIN,
} from "./e2e/paths";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl) throw new Error("TEST_DATABASE_URL is required for Playwright E2E");

export default defineConfig({
  testDir: "./e2e",
  testMatch: "job-monitor.spec.ts",
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: "list",
  globalSetup: "./e2e/global-setup.ts",
  globalTeardown: "./e2e/global-teardown.ts",
  use: {
    baseURL: E2E_WEB_ORIGIN,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      command: "pnpm exec tsx e2e/fixture-server.ts",
      url: E2E_FIXTURE_ORIGIN,
      reuseExistingServer: false,
      timeout: 30_000,
      env: {
        JOB_MONITOR_E2E_STATE_FILE: E2E_STATE_FILE,
      },
    },
    {
      command: "pnpm dev --hostname 127.0.0.1 --port 3210",
      url: E2E_WEB_ORIGIN,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        DATABASE_URL: databaseUrl,
        AUTH_SECRET: "e2e-auth-secret-that-is-at-least-32-characters",
        AUTH_GOOGLE_ID: "e2e-google-client-id",
        AUTH_GOOGLE_SECRET: "e2e-google-client-secret",
        ADMIN_EMAIL: "owner@example.com",
        RESEND_API_KEY: "re_e2e_never_sent",
        RESEND_FROM: "Job Monitor <sender@example.com>",
        NOTIFICATION_EMAIL: "owner@example.com",
        APP_URL: "https://jobs.example.test",
        CRON_SECRET: E2E_CRON_SECRET,
        SCRAPER_INGEST_SECRET: E2E_SCRAPER_SECRET,
        AUTH_TRUST_HOST: "true",
        CI: "true",
        JOB_MONITOR_E2E_MODE: "playwright",
        JOB_MONITOR_E2E_FIXTURE_ORIGIN: E2E_FIXTURE_ORIGIN,
        JOB_MONITOR_E2E_CLOCK_FILE: E2E_CLOCK_FILE,
        JOB_MONITOR_E2E_MAILBOX_FILE: E2E_MAILBOX_FILE,
      },
    },
  ],
});
