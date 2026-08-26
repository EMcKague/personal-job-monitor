import { describe, expect, it } from "vitest";
import { parseScraperEnv, parseWebEnv } from "./env";

const webEnv = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/jobs",
  AUTH_SECRET: "a".repeat(32),
  AUTH_GOOGLE_ID: "google-id",
  AUTH_GOOGLE_SECRET: "google-secret",
  ADMIN_EMAIL: "owner@example.com",
  RESEND_API_KEY: "re_test",
  RESEND_FROM: "Job Watch <onboarding@resend.dev>",
  NOTIFICATION_EMAIL: "owner@example.com",
  APP_URL: "https://jobs.example.com",
  CRON_SECRET: "c".repeat(32),
  SCRAPER_INGEST_SECRET: "s".repeat(32),
};

describe("environment parsing", () => {
  it("parses a complete web environment", () => {
    expect(parseWebEnv(webEnv).ADMIN_EMAIL).toBe("owner@example.com");
  });

  it("rejects a short cron secret", () => {
    expect(() => parseWebEnv({ ...webEnv, CRON_SECRET: "short" })).toThrow();
  });

  it("limits scraper configuration to two secrets", () => {
    expect(
      parseScraperEnv({
        APP_URL: "https://jobs.example.com",
        SCRAPER_INGEST_SECRET: "s".repeat(32),
      }),
    ).toEqual({
      APP_URL: "https://jobs.example.com",
      SCRAPER_INGEST_SECRET: "s".repeat(32),
    });
  });
});
