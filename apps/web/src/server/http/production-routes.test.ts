import { beforeEach, describe, expect, it, vi } from "vitest";

const runtimeMocks = vi.hoisted(() => ({
  parseWebEnv: vi.fn(),
  createDatabase: vi.fn(),
  createE2eServerRuntime: vi.fn(),
  createResendSender: vi.fn(),
  createSafeFetch: vi.fn(),
  createAdapter: vi.fn(() => ({ adapterType: "test", scrape: vi.fn() })),
  createScanRun: vi.fn(),
  leaseSources: vi.fn(),
}));

vi.mock("@job-monitor/config", () => ({ parseWebEnv: runtimeMocks.parseWebEnv }));

vi.mock("@job-monitor/adapters", () => ({
  createAshbyAdapter: runtimeMocks.createAdapter,
  createGreenhouseAdapter: runtimeMocks.createAdapter,
  createLeverAdapter: runtimeMocks.createAdapter,
  createSafeFetch: runtimeMocks.createSafeFetch,
  createStaticHtmlAdapter: runtimeMocks.createAdapter,
}));

vi.mock("@job-monitor/email", () => ({ createResendSender: runtimeMocks.createResendSender }));

vi.mock("../e2e-runtime", () => ({
  createE2eServerRuntime: runtimeMocks.createE2eServerRuntime,
}));

vi.mock("@job-monitor/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@job-monitor/db")>()),
  createDatabase: runtimeMocks.createDatabase,
  createScanRun: runtimeMocks.createScanRun,
  leaseSources: runtimeMocks.leaseSources,
}));

const SCRAPER_SECRET = "s".repeat(32);
const CRON_SECRET = "c".repeat(32);
const RUN_ID = "10000000-0000-4000-8000-000000000001";
const morning = new Date("2026-08-26T12:00:00.000Z");

function request(path: string, secret?: string): Request {
  return new Request(`https://monitor.example.com${path}`, {
    method: path.includes("/internal/") ? "POST" : "GET",
    headers: {
      ...(secret === undefined ? {} : { authorization: `Bearer ${secret}` }),
      "content-type": "application/json",
    },
    body: path.includes("/internal/") ? JSON.stringify({ trigger: "manual" }) : undefined,
  });
}

async function productionRoutes() {
  vi.resetModules();
  return import("./production-routes");
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv("SCRAPER_INGEST_SECRET", SCRAPER_SECRET);
  vi.stubEnv("CRON_SECRET", CRON_SECRET);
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
  ]) {
    vi.stubEnv(name, "");
  }
  runtimeMocks.parseWebEnv.mockImplementation(() => {
    throw new Error("unrelated full runtime configuration is invalid");
  });
  runtimeMocks.createE2eServerRuntime.mockReturnValue(null);
  let adapterIndex = 0;
  runtimeMocks.createAdapter.mockImplementation(() => ({
    adapterType: `test-${adapterIndex++}`,
    scrape: vi.fn(),
  }));
});

describe("production route authorization boundary", () => {
  it.each([
    ["scraper sources", "handleScraperSources", "/api/internal/scraper/sources"],
    ["scraper ingest", "handleScraperIngest", "/api/internal/scraper/ingest"],
    ["scraper complete", "handleScraperComplete", "/api/internal/scraper/complete"],
    ["scan cron", "handleLightweightCron", "/api/cron/scan-lightweight"],
    ["digest cron", "handleDigestCron", "/api/cron/digest"],
  ] as const)(
    "returns a uniform 401 for missing/wrong %s auth without constructing the runtime",
    async (_label, exportName, path) => {
      const routes = await productionRoutes();
      const handler = routes[exportName];

      for (const secret of [undefined, "wrong-secret"]) {
        const response = await handler(request(path, secret));

        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({
          error: { code: "unauthorized", message: "Unauthorized" },
        });
      }
      expect(runtimeMocks.parseWebEnv).not.toHaveBeenCalled();
      expect(runtimeMocks.createDatabase).not.toHaveBeenCalled();
      expect(runtimeMocks.createResendSender).not.toHaveBeenCalled();
      expect(runtimeMocks.createSafeFetch).not.toHaveBeenCalled();
    },
  );

  it("fails closed without disclosing an invalid relevant bearer configuration", async () => {
    vi.stubEnv("SCRAPER_INGEST_SECRET", "short");
    const { handleScraperSources } = await productionRoutes();

    const response = await handleScraperSources(request("/api/internal/scraper/sources", "short"));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: { code: "unauthorized", message: "Unauthorized" },
    });
    expect(runtimeMocks.parseWebEnv).not.toHaveBeenCalled();
  });

  it("constructs the full runtime only after the outer bearer succeeds", async () => {
    runtimeMocks.parseWebEnv.mockReturnValue({
      DATABASE_URL: "postgresql://ignored",
      AUTH_SECRET: "a".repeat(32),
      AUTH_GOOGLE_ID: "google-id",
      AUTH_GOOGLE_SECRET: "google-secret",
      ADMIN_EMAIL: "owner@example.com",
      RESEND_API_KEY: "re_test",
      RESEND_FROM: "Job Monitor <jobs@example.com>",
      NOTIFICATION_EMAIL: "owner@example.com",
      APP_URL: "https://monitor.example.com",
      CRON_SECRET,
      SCRAPER_INGEST_SECRET: SCRAPER_SECRET,
    });
    runtimeMocks.createDatabase.mockReturnValue({});
    runtimeMocks.createSafeFetch.mockReturnValue(vi.fn());
    runtimeMocks.createResendSender.mockReturnValue({ send: vi.fn() });
    runtimeMocks.createScanRun.mockResolvedValue({
      created: true,
      run: {
        id: RUN_ID,
        idempotencyKey: "browser:manual:30000000-0000-4000-8000-000000000001",
        runtime: "github_actions",
        trigger: "manual",
        slot: "manual",
        localDate: null,
        status: "running",
        startedAt: morning,
        finishedAt: null,
        expectedSources: 0,
        completedSources: 0,
        summary: {},
      },
    });
    runtimeMocks.leaseSources.mockResolvedValue([]);
    const { handleScraperSources } = await productionRoutes();

    const response = await handleScraperSources(
      request("/api/internal/scraper/sources", SCRAPER_SECRET),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ scanRunId: RUN_ID, sources: [] });
    expect(runtimeMocks.parseWebEnv).toHaveBeenCalledTimes(1);
    expect(runtimeMocks.createDatabase).toHaveBeenCalledTimes(1);
  });

  it("uses and force-closes a fresh database client for every authorized lightweight cron", async () => {
    const clients = Array.from({ length: 2 }, () => ({
      $client: { end: vi.fn(async () => undefined) },
    }));
    runtimeMocks.parseWebEnv.mockReturnValue({
      DATABASE_URL: "postgresql://isolated-lightweight",
      AUTH_SECRET: "a".repeat(32),
      AUTH_GOOGLE_ID: "google-id",
      AUTH_GOOGLE_SECRET: "google-secret",
      ADMIN_EMAIL: "owner@example.com",
      RESEND_API_KEY: "re_test",
      RESEND_FROM: "Job Monitor <jobs@example.com>",
      NOTIFICATION_EMAIL: "owner@example.com",
      APP_URL: "https://monitor.example.com",
      CRON_SECRET,
      SCRAPER_INGEST_SECRET: SCRAPER_SECRET,
    });
    runtimeMocks.createDatabase.mockReturnValueOnce(clients[0]).mockReturnValueOnce(clients[1]);
    runtimeMocks.createE2eServerRuntime.mockReturnValue({
      fetch: vi.fn(),
      now: () => new Date("2026-08-26T13:00:00.000Z"),
      sender: { send: vi.fn() },
    });
    const { handleLightweightCron } = await productionRoutes();

    const first = await handleLightweightCron(request("/api/cron/scan-lightweight", CRON_SECRET));
    const second = await handleLightweightCron(request("/api/cron/scan-lightweight", CRON_SECRET));

    expect(await first.json()).toEqual({ skipped: true, reason: "outside_local_slot" });
    expect(await second.json()).toEqual({ skipped: true, reason: "outside_local_slot" });
    expect(runtimeMocks.createDatabase).toHaveBeenCalledTimes(2);
    expect(clients[0]?.$client.end).toHaveBeenCalledWith({ timeout: 0 });
    expect(clients[1]?.$client.end).toHaveBeenCalledWith({ timeout: 0 });
  });

  it("keeps other protected routes on a separate cached runtime after lightweight cleanup", async () => {
    const lightweightClient = { $client: { end: vi.fn(async () => undefined) } };
    const sharedClient = { $client: { end: vi.fn(async () => undefined) } };
    runtimeMocks.parseWebEnv.mockReturnValue({
      DATABASE_URL: "postgresql://runtime-boundaries",
      AUTH_SECRET: "a".repeat(32),
      AUTH_GOOGLE_ID: "google-id",
      AUTH_GOOGLE_SECRET: "google-secret",
      ADMIN_EMAIL: "owner@example.com",
      RESEND_API_KEY: "re_test",
      RESEND_FROM: "Job Monitor <jobs@example.com>",
      NOTIFICATION_EMAIL: "owner@example.com",
      APP_URL: "https://monitor.example.com",
      CRON_SECRET,
      SCRAPER_INGEST_SECRET: SCRAPER_SECRET,
    });
    runtimeMocks.createDatabase
      .mockReturnValueOnce(lightweightClient)
      .mockReturnValueOnce(sharedClient);
    runtimeMocks.createE2eServerRuntime.mockReturnValue({
      fetch: vi.fn(),
      now: () => new Date("2026-08-26T13:00:00.000Z"),
      sender: { send: vi.fn() },
    });
    runtimeMocks.createScanRun.mockResolvedValue({
      created: true,
      run: {
        id: RUN_ID,
        idempotencyKey: "browser:manual:30000000-0000-4000-8000-000000000001",
        runtime: "github_actions",
        trigger: "manual",
        slot: "manual",
        localDate: null,
        status: "running",
        startedAt: morning,
        finishedAt: null,
        expectedSources: 0,
        completedSources: 0,
        summary: {},
      },
    });
    runtimeMocks.leaseSources.mockResolvedValue([]);
    const { handleLightweightCron, handleScraperSources } = await productionRoutes();

    await handleLightweightCron(request("/api/cron/scan-lightweight", CRON_SECRET));
    await handleScraperSources(request("/api/internal/scraper/sources", SCRAPER_SECRET));
    await handleScraperSources(request("/api/internal/scraper/sources", SCRAPER_SECRET));

    expect(runtimeMocks.createDatabase).toHaveBeenCalledTimes(2);
    expect(lightweightClient.$client.end).toHaveBeenCalledWith({ timeout: 0 });
    expect(sharedClient.$client.end).not.toHaveBeenCalled();
    expect(runtimeMocks.createScanRun.mock.calls.map(([db]) => db)).toEqual([
      sharedClient,
      sharedClient,
    ]);
  });
});
