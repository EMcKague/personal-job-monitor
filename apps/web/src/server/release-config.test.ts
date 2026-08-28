import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  BROWSER_ASSIGNMENT_LEASE_MS,
  BROWSER_COMPLETION_RESERVE_MS,
  BROWSER_RUN_BUDGET_MS,
  BROWSER_SOURCE_BUDGET_MS,
  BROWSER_SOURCE_INGEST_RESERVE_MS,
  BROWSER_SOURCE_WORK_BUDGET_MS,
  BROWSER_WORK_BUDGET_MS,
  LIGHTWEIGHT_SCAN_BUDGET_MS,
  LIGHTWEIGHT_SCAN_DURABLE_TAIL_RESERVE_MS,
  LIGHTWEIGHT_SCAN_WORK_BUDGET_MS,
} from "@job-monitor/core";

const repositoryRoot = fileURLToPath(new URL("../../../../", import.meta.url));

async function text(path: string): Promise<string> {
  return readFile(new URL(path, `file://${repositoryRoot}/`), "utf8");
}

async function json(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await text(path)) as Record<string, unknown>;
}

async function workflow(path: string): Promise<Record<string, unknown>> {
  return parse(await text(path)) as Record<string, unknown>;
}

function record(value: unknown): Record<string, unknown> {
  expect(value).toBeTypeOf("object");
  expect(value).not.toBeNull();
  expect(Array.isArray(value)).toBe(false);
  return value as Record<string, unknown>;
}

function list(value: unknown): unknown[] {
  expect(Array.isArray(value)).toBe(true);
  return value as unknown[];
}

function runCommands(job: Record<string, unknown>): string[] {
  return list(job.steps)
    .map(record)
    .flatMap((step) => (typeof step.run === "string" ? [step.run] : []));
}

describe("release deployment configuration", () => {
  it("registers six unique Denver-gated daily crons and a 300-second lightweight ceiling", async () => {
    const config = await json("apps/web/vercel.json");
    const crons = list(config.crons);

    expect(config.$schema).toBe("https://openapi.vercel.sh/vercel.json");
    expect(
      record(record(config.functions)["app/api/cron/scan-lightweight/route.ts"]).maxDuration,
    ).toBe(300);
    expect(crons).toEqual([
      {
        path: "/api/cron/scan-lightweight?slot=morning-scan&offset=mdt",
        schedule: "0 12 * * *",
      },
      {
        path: "/api/cron/scan-lightweight?slot=morning-scan&offset=mst",
        schedule: "0 13 * * *",
      },
      {
        path: "/api/cron/scan-lightweight?slot=evening-scan&offset=mdt",
        schedule: "0 23 * * *",
      },
      {
        path: "/api/cron/scan-lightweight?slot=evening-scan&offset=mst",
        schedule: "0 0 * * *",
      },
      {
        path: "/api/cron/digest?slot=daily-digest&offset=mdt",
        schedule: "0 0 * * *",
      },
      {
        path: "/api/cron/digest?slot=daily-digest&offset=mst",
        schedule: "0 1 * * *",
      },
    ]);
    const paths = crons.map((cron) => String(record(cron).path));
    expect(new Set(paths).size).toBe(6);
  });

  it("uses a serial PostgreSQL 17 CI gate with pinned Node, pnpm, and Chromium", async () => {
    const source = await text(".github/workflows/ci.yml");
    const config = await workflow(".github/workflows/ci.yml");
    const verify = record(record(config.jobs).verify);
    const postgres = record(record(verify.services).postgres);
    const commands = runCommands(verify).join("\n");

    expect(config.permissions).toEqual({ contents: "read" });
    expect(postgres.image).toBe("postgres:17-alpine");
    expect(record(verify.env).TEST_DATABASE_URL).toBe(
      "postgresql://postgres:postgres@localhost:5432/job_monitor",
    );
    expect(source).toContain("node-version: 22");
    expect(source).toContain("version: 9.12.0");
    expect(source).toContain("cache: pnpm");
    expect(commands).toContain("pnpm install --frozen-lockfile");
    expect(commands).toContain("playwright install --with-deps chromium");
    expect(commands).toContain("pnpm format:check");
    expect(commands).toContain("pnpm lint");
    expect(commands).toContain("pnpm typecheck");
    expect(commands).toContain("pnpm test:serial");
    expect(commands).toContain("pnpm test:email");
    expect(commands).toContain("pnpm test:scraper");
    expect(commands).toContain("pnpm build");
    expect(commands).toContain("pnpm test:e2e");
    expect(source).not.toContain("ms-playwright");
    expect(source).not.toMatch(/secrets\.(?:DATABASE_URL|RESEND_API_KEY)/);
  });

  it("keeps live smoke manual, bounded, read-only, and free of application secrets", async () => {
    const source = await text(".github/workflows/live-smoke.yml");
    const config = await workflow(".github/workflows/live-smoke.yml");
    const dispatch = record(record(config.on).workflow_dispatch);
    const smoke = record(record(config.jobs).smoke);
    const commands = runCommands(smoke).join("\n");

    expect(Object.keys(record(config.on))).toEqual(["workflow_dispatch"]);
    expect(record(record(dispatch.inputs).source_url).required).toBe(true);
    expect(config.permissions).toEqual({ contents: "read" });
    expect(smoke["timeout-minutes"]).toBe(10);
    expect(source).toContain("SOURCE_URL: ${{ inputs.source_url }}");
    expect(commands).toContain("pnpm --filter @job-monitor/scraper live-smoke");
    expect(source).not.toContain("secrets.");
    expect(source).not.toMatch(/(?:DATABASE_URL|RESEND_API_KEY|AUTH_SECRET|CRON_SECRET)/);
  });

  it("retains the browser worker's two-secret, least-privilege 30-minute envelope", async () => {
    const source = await text(".github/workflows/browser-scan.yml");
    const config = await workflow(".github/workflows/browser-scan.yml");
    const scan = record(record(config.jobs).scan);

    expect(config.permissions).toEqual({ contents: "read" });
    expect(scan["timeout-minutes"]).toBe(30);
    const referencedSecrets = [...source.matchAll(/secrets\.([A-Z0-9_]+)/g)].map(
      (match) => match[1],
    );
    expect([...new Set(referencedSecrets)].sort()).toEqual(["APP_URL", "SCRAPER_INGEST_SECRET"]);
  });

  it("keeps one exact budget and lease relationship for both scan runtimes", () => {
    expect(LIGHTWEIGHT_SCAN_BUDGET_MS).toBe(240_000);
    expect(LIGHTWEIGHT_SCAN_WORK_BUDGET_MS).toBe(210_000);
    expect(LIGHTWEIGHT_SCAN_WORK_BUDGET_MS + LIGHTWEIGHT_SCAN_DURABLE_TAIL_RESERVE_MS).toBe(
      LIGHTWEIGHT_SCAN_BUDGET_MS,
    );
    expect(BROWSER_SOURCE_BUDGET_MS).toBe(240_000);
    expect(BROWSER_SOURCE_WORK_BUDGET_MS).toBe(210_000);
    expect(BROWSER_SOURCE_WORK_BUDGET_MS + BROWSER_SOURCE_INGEST_RESERVE_MS).toBe(
      BROWSER_SOURCE_BUDGET_MS,
    );
    expect(BROWSER_WORK_BUDGET_MS + BROWSER_COMPLETION_RESERVE_MS).toBe(BROWSER_RUN_BUDGET_MS);
    expect(BROWSER_ASSIGNMENT_LEASE_MS).toBe(BROWSER_RUN_BUDGET_MS + BROWSER_COMPLETION_RESERVE_MS);
  });

  it("exposes deterministic root database and release-gate scripts", async () => {
    const manifest = await json("package.json");
    expect(record(manifest.scripts)).toMatchObject({
      "db:generate": "pnpm --filter @job-monitor/db db:generate",
      "db:migrate": "pnpm --filter @job-monitor/db db:migrate",
      "db:seed": "pnpm exec tsx apps/web/src/server/seed-cli.ts",
      "test:serial": "vitest run --no-file-parallelism",
      "test:email": "vitest run packages/email --no-file-parallelism",
      "test:scraper": "vitest run apps/scraper --no-file-parallelism",
      "test:e2e": "pnpm --filter @job-monitor/web exec playwright test",
    });
  });

  it("documents the complete self-hosting, operations, safety, and current official boundaries", async () => {
    const readme = await text("README.md");
    const selfHosting = await text("docs/self-hosting.md");
    const operations = await text("docs/operations.md");
    const documentation = `${readme}\n${selfHosting}\n${operations}`;

    for (const name of [
      "DATABASE_URL",
      "AUTH_SECRET",
      "AUTH_GOOGLE_ID",
      "AUTH_GOOGLE_SECRET",
      "ADMIN_EMAIL",
      "RESEND_API_KEY",
      "RESEND_FROM",
      "NOTIFICATION_EMAIL",
      "APP_URL",
      "CRON_SECRET",
      "SCRAPER_INGEST_SECRET",
    ]) {
      expect(selfHosting).toContain(`\`${name}\``);
    }
    expect(selfHosting).toContain("http://localhost:3000/api/auth/callback/google");
    expect(selfHosting).toContain("https://YOUR_DEPLOYMENT_DOMAIN/api/auth/callback/google");
    expect(selfHosting).toContain("https://www.domo.com/company/careers");
    expect(selfHosting).toContain("ten non-archived identities");
    expect(selfHosting).toContain("nine active sources plus Domo");
    expect(selfHosting).toContain("`unsupported`/inactive");
    expect(selfHosting).toContain("**only** these Actions secrets");
    expect(selfHosting).toContain("writes no records");
    expect(selfHosting).toContain("sends no email");
    expect(selfHosting).toContain("ten-minute GitHub job hard cap");
    expect(selfHosting).not.toContain("eight-minute internal cap");
    expect(operations).toContain("four-minute total budget: 210 seconds");
    expect(operations).toContain("19 minutes for source work");
    expect(operations).toContain("21-minute durable lease");
    expect(operations).toContain("Two consecutive adapter/source `time_budget_exceeded`");
    expect(selfHosting).toContain("210 seconds for adapter");
    expect(selfHosting).toContain("30 seconds for durable");
    expect(operations).toContain("GitHub job has a 30-minute outer cap");
    expect(documentation).toContain("20 minutes × 2 runs/day × 31 days = 1,240 minutes/month");
    expect(documentation).toContain("760");
    expect(documentation).toContain("Fluid Compute");
    expect(documentation).toContain("300-second");
    expect(documentation).toContain("240-second");
    expect(documentation).toContain("100 cron jobs");
    expect(documentation).toContain("$0");

    for (const status of [
      "healthy",
      "warning",
      "failing",
      "unsupported",
      "policy_blocked",
      "cost_blocked",
      "paused",
    ]) {
      expect(operations).toContain(`\`${status}\``);
    }
    for (const category of [
      "network_timeout",
      "rate_limited",
      "http_error",
      "markup_changed",
      "zero_result_anomaly",
      "pagination_incomplete",
      "browser_blocked",
      "captcha_detected",
      "policy_disallowed",
      "time_budget_exceeded",
      "payload_invalid",
      "ingestion_unauthorized",
      "qualification_parse_warning",
      "email_delivery_failed",
      "unexpected_error",
    ]) {
      expect(operations).toContain(`\`${category}\``);
    }

    for (const officialUrl of [
      "https://vercel.com/docs/cron-jobs/usage-and-pricing",
      "https://vercel.com/docs/cron-jobs/manage-cron-jobs",
      "https://vercel.com/docs/functions/configuring-functions/duration",
      "https://docs.github.com/en/billing/reference/product-usage-included",
      "https://docs.github.com/en/billing/concepts/product-billing/github-actions",
      "https://playwright.dev/docs/ci",
      "https://developers.google.com/identity/protocols/oauth2/web-server",
      "https://vercel.com/marketplace/neon",
      "https://resend.com/docs/knowledge-base/403-error-resend-dev-domain",
      "https://resend.com/docs/dashboard/domains/introduction",
      "https://neon.com/pricing",
      "https://resend.com/pricing",
    ]) {
      expect(documentation).toContain(officialUrl);
    }
  });
});
