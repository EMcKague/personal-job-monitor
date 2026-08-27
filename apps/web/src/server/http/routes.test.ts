import type { ScrapeResult } from "@job-monitor/core";
import {
  BrowserIngestionConflictError,
  completeBrowserScanRun,
  createCompany,
  createScanRun,
  createSource,
  leaseSources,
  recordSourceScan,
  type ScanRun,
  type SourceWithCompany,
} from "@job-monitor/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyMigrations, testDb, truncateAll } from "../../../../../scripts/test-database";
import {
  createDigestCronHandler,
  createLightweightCronHandler,
  createScraperCompleteHandler,
  createScraperIngestHandler,
  createScraperSourcesHandler,
  type DigestCronDependencies,
  type LightweightCronDependencies,
  type ScraperCompleteDependencies,
  type ScraperIngestDependencies,
  type ScraperSourcesDependencies,
} from "./routes";

const SCRAPER_SECRET = "scraper-secret-that-is-long-enough-for-tests";
const CRON_SECRET = "cron-secret-that-is-long-enough-for-tests";
const SOURCE_ID = "00000000-0000-4000-8000-000000000001";
const OTHER_SOURCE_ID = "00000000-0000-4000-8000-000000000002";
const RUN_ID = "10000000-0000-4000-8000-000000000001";
const JOB_ID = "20000000-0000-4000-8000-000000000001";
const MANUAL_ID = "30000000-0000-4000-8000-000000000001";
const morning = new Date("2026-08-26T12:00:00.000Z");
const evening = new Date("2026-08-26T23:00:00.000Z");
const digestTime = new Date("2026-08-27T00:00:00.000Z");

function source(overrides: Partial<SourceWithCompany> = {}): SourceWithCompany {
  return {
    id: SOURCE_ID,
    companyId: "40000000-0000-4000-8000-000000000001",
    name: "Acme browser board",
    url: "https://careers.example.com/jobs",
    detectedAdapterType: "playwright",
    detectedRuntime: "github_actions",
    adapterType: "playwright",
    adapterConfig: { itemSelector: ".job" },
    adapterVersion: null,
    runtime: "github_actions",
    classificationDiagnostics: [{ message: "internal classification note" }],
    adapterOverrideType: null,
    runtimeOverride: null,
    status: "healthy",
    active: true,
    lastAttemptedAt: null,
    lastSucceededAt: null,
    lastMatchAt: null,
    lastJobCount: null,
    consecutiveFailures: 0,
    consecutiveBudgetFailures: 0,
    leaseOwner: RUN_ID,
    leaseExpiresAt: new Date("2026-08-26T12:05:00.000Z"),
    createdAt: new Date("2026-08-01T00:00:00.000Z"),
    updatedAt: new Date("2026-08-01T00:00:00.000Z"),
    archivedAt: null,
    company: {
      id: "40000000-0000-4000-8000-000000000001",
      name: "Acme",
      kind: "standard",
      notes: "private owner note",
      createdAt: new Date("2026-08-01T00:00:00.000Z"),
      updatedAt: new Date("2026-08-01T00:00:00.000Z"),
      archivedAt: null,
    },
    ...overrides,
  };
}

function scanRun(overrides: Partial<ScanRun> = {}): ScanRun {
  return {
    id: RUN_ID,
    idempotencyKey: "browser:morning-scan:2026-08-26",
    runtime: "github_actions",
    trigger: "schedule",
    slot: "morning-scan",
    localDate: "2026-08-26",
    status: "running",
    startedAt: morning,
    finishedAt: null,
    expectedSources: 1,
    completedSources: 0,
    summary: {},
    ...overrides,
  };
}

function scrapeResult(overrides: Partial<ScrapeResult> = {}): ScrapeResult {
  return {
    sourceId: SOURCE_ID,
    adapterVersion: "playwright-v1",
    startedAt: "2026-08-26T12:00:01.000Z",
    finishedAt: "2026-08-26T12:00:02.000Z",
    complete: true,
    emptyResultConfirmed: true,
    jobs: [],
    diagnostics: [],
    ...overrides,
  };
}

const ingestSummary = {
  discovered: 1,
  updated: 0,
  inactivated: 0,
  reactivated: 0,
  newApplyNowJobIds: [JOB_ID],
  newGoalJobIds: [],
};

function post(path: string, body: unknown, secret = SCRAPER_SECRET): Request {
  return new Request(`https://monitor.example.com${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${secret}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function cron(path: string, secret = CRON_SECRET): Request {
  return new Request(`https://monitor.example.com${path}`, {
    headers: { authorization: `Bearer ${secret}` },
  });
}

async function responseJson(response: Response): Promise<unknown> {
  return response.json();
}

function sourceDependencies(
  overrides: Partial<ScraperSourcesDependencies> = {},
): ScraperSourcesDependencies {
  return {
    secret: SCRAPER_SECRET,
    now: () => morning,
    randomId: () => MANUAL_ID,
    createScanRun: async (input) => ({
      created: true,
      run: scanRun({
        idempotencyKey: input.idempotencyKey,
        trigger: input.trigger,
        slot: input.slot ?? null,
        localDate: input.localDate ?? null,
        startedAt: input.startedAt,
        expectedSources: input.expectedSources,
      }),
    }),
    leaseSources: async () => [source()],
    ...overrides,
  };
}

function ingestDependencies(
  overrides: Partial<ScraperIngestDependencies> = {},
): ScraperIngestDependencies {
  return {
    secret: SCRAPER_SECRET,
    now: () => new Date("2026-08-26T12:00:03.000Z"),
    findSource: async () => source(),
    ingestBrowserResult: async () => ({
      sourceScan: { id: "50000000-0000-4000-8000-000000000001" },
      summary: ingestSummary,
    }),
    recordSourceScan: async () => ({ id: "50000000-0000-4000-8000-000000000001" }),
    updateSource: async (_id, patch) => source(patch),
    releaseSourceLease: async () => undefined,
    ...overrides,
  };
}

function completeDependencies(
  overrides: Partial<ScraperCompleteDependencies> = {},
): ScraperCompleteDependencies {
  return {
    secret: SCRAPER_SECRET,
    now: () => new Date("2026-08-26T12:00:05.000Z"),
    completeScanRun: async () => ({
      finalized: true,
      run: scanRun({ status: "complete", finishedAt: new Date("2026-08-26T12:00:04.000Z") }),
    }),
    finalizeImmediateBatch: async () => undefined,
    hasImmediateNotification: async () => true,
    processNotificationOutbox: async () => ({ claimed: 1, delivered: 1, failed: 0 }),
    ...overrides,
  };
}

describe("scraper route authorization and validation", () => {
  it.each([
    [
      "sources",
      () => createScraperSourcesHandler(sourceDependencies()),
      "/api/internal/scraper/sources",
      { trigger: "manual" },
    ],
    [
      "ingest",
      () => createScraperIngestHandler(ingestDependencies()),
      "/api/internal/scraper/ingest",
      { scanRunId: RUN_ID, sourceId: SOURCE_ID, result: scrapeResult() },
    ],
    [
      "complete",
      () => createScraperCompleteHandler(completeDependencies()),
      "/api/internal/scraper/complete",
      {
        scanRunId: RUN_ID,
        finishedAt: "2026-08-26T12:00:04.000Z",
        workerSummary: { succeeded: 1, failed: 0, durationMs: 4_000 },
      },
    ],
  ])("returns the same safe 401 for the %s route", async (_label, handler, path, body) => {
    const response = await handler()(post(path, body, "wrong-secret"));

    expect(response.status).toBe(401);
    expect(await responseJson(response)).toEqual({
      error: { code: "unauthorized", message: "Unauthorized" },
    });
  });

  it.each([
    ["sources", createScraperSourcesHandler(sourceDependencies()), { trigger: "automatic" }],
    [
      "ingest",
      createScraperIngestHandler(ingestDependencies()),
      { scanRunId: RUN_ID, sourceId: SOURCE_ID, result: { complete: true } },
    ],
    [
      "complete",
      createScraperCompleteHandler(completeDependencies()),
      {
        scanRunId: RUN_ID,
        finishedAt: "not-an-instant",
        workerSummary: { succeeded: -1, failed: 0, durationMs: 0 },
      },
    ],
  ])("returns the same safe 400 for an invalid %s payload", async (_label, handler, body) => {
    const response = await handler(post("/api/internal/scraper/test", body));

    expect(response.status).toBe(400);
    expect(await responseJson(response)).toEqual({
      error: { code: "invalid_request", message: "Invalid request" },
    });
  });
});

describe("POST /api/internal/scraper/sources", () => {
  it("creates a manual browser run, leases github_actions sources, and returns only assignment fields", async () => {
    const calls: Array<{ operation: string; input: unknown }> = [];
    const handler = createScraperSourcesHandler(
      sourceDependencies({
        createScanRun: async (input) => {
          calls.push({ operation: "create", input });
          return { created: true, run: scanRun({ idempotencyKey: input.idempotencyKey }) };
        },
        leaseSources: async (input) => {
          calls.push({ operation: "lease", input });
          return [source()];
        },
      }),
    );

    const response = await handler(
      post("/api/internal/scraper/sources", {
        trigger: "manual",
        requestedSourceId: SOURCE_ID,
      }),
    );

    expect(response.status).toBe(200);
    expect(await responseJson(response)).toEqual({
      scanRunId: RUN_ID,
      sources: [
        {
          id: SOURCE_ID,
          name: "Acme browser board",
          url: "https://careers.example.com/jobs",
          adapterType: "playwright",
          adapterConfig: { itemSelector: ".job" },
          leaseOwner: RUN_ID,
          budgetMs: 240_000,
        },
      ],
    });
    expect(calls).toEqual([
      {
        operation: "create",
        input: {
          idempotencyKey: `browser:manual:${MANUAL_ID}`,
          runtime: "github_actions",
          trigger: "manual",
          slot: "manual",
          localDate: null,
          startedAt: morning,
          expectedSources: 0,
        },
      },
      {
        operation: "lease",
        input: {
          runtime: "github_actions",
          scanRunId: RUN_ID,
          requestedSourceId: SOURCE_ID,
          limit: 100,
          now: morning,
          leaseMs: 300_000,
        },
      },
    ]);
  });

  it("derives one runtime-prefixed scheduled key server-side for duplicate browser assignments", async () => {
    const keys: string[] = [];
    const handler = createScraperSourcesHandler(
      sourceDependencies({
        createScanRun: async (input) => {
          keys.push(input.idempotencyKey);
          return {
            created: keys.length === 1,
            run: scanRun({ idempotencyKey: input.idempotencyKey }),
          };
        },
        leaseSources: async () => [],
      }),
    );

    const first = await handler(post("/api/internal/scraper/sources", { trigger: "schedule" }));
    const duplicate = await handler(post("/api/internal/scraper/sources", { trigger: "schedule" }));

    expect(first.status).toBe(200);
    expect(await responseJson(first)).toEqual({ scanRunId: RUN_ID, sources: [] });
    expect(await responseJson(duplicate)).toEqual({ scanRunId: RUN_ID, sources: [] });
    expect(keys).toEqual(["browser:morning-scan:2026-08-26", "browser:morning-scan:2026-08-26"]);
    expect(keys).not.toContain("morning-scan:2026-08-26");
  });

  it("rejects a scheduled assignment outside a live Denver scan slot", async () => {
    const createScanRun = vi.fn(sourceDependencies().createScanRun);
    const handler = createScraperSourcesHandler(
      sourceDependencies({ now: () => new Date("2026-08-26T13:00:00.000Z"), createScanRun }),
    );

    const response = await handler(post("/api/internal/scraper/sources", { trigger: "schedule" }));

    expect(response.status).toBe(409);
    expect(await responseJson(response)).toEqual({
      error: { code: "conflict", message: "Request conflicts with current state" },
    });
    expect(createScanRun).not.toHaveBeenCalled();
  });
});

describe("POST /api/internal/scraper/ingest", () => {
  it("atomically ingests a trusted result, applies health, releases its fenced lease, and projects the summary", async () => {
    const order: string[] = [];
    const ingested: unknown[] = [];
    const updates: unknown[] = [];
    const handler = createScraperIngestHandler(
      ingestDependencies({
        findSource: async () => {
          order.push("find");
          return source();
        },
        ingestBrowserResult: async (input) => {
          order.push("ingest");
          ingested.push(input);
          return { sourceScan: { id: "scan" }, summary: ingestSummary };
        },
        updateSource: async (id, patch) => {
          order.push("health");
          updates.push({ id, patch });
          return source(patch);
        },
        releaseSourceLease: async (sourceId, owner) => {
          order.push("release");
          expect({ sourceId, owner }).toEqual({ sourceId: SOURCE_ID, owner: RUN_ID });
        },
      }),
    );

    const response = await handler(
      post("/api/internal/scraper/ingest", {
        scanRunId: RUN_ID,
        sourceId: SOURCE_ID,
        result: scrapeResult(),
      }),
    );

    expect(response.status).toBe(200);
    expect(await responseJson(response)).toEqual({ accepted: true, summary: ingestSummary });
    expect(order).toEqual(["find", "ingest", "health", "release"]);
    expect(ingested[0]).toMatchObject({
      scanRunId: RUN_ID,
      source: { id: SOURCE_ID },
      observedAt: new Date("2026-08-26T12:00:03.000Z"),
      sourceScan: {
        adapterType: "playwright",
        durationMs: 1_000,
        observedCount: 0,
        complete: true,
        status: "healthy",
        diagnostics: [],
      },
    });
    expect(updates).toEqual([
      {
        id: SOURCE_ID,
        patch: {
          status: "healthy",
          consecutiveFailures: 0,
          consecutiveBudgetFailures: 0,
          lastAttemptedAt: new Date("2026-08-26T12:00:01.000Z"),
          lastSucceededAt: new Date("2026-08-26T12:00:03.000Z"),
          lastJobCount: 0,
        },
      },
    ]);
  });

  it("treats a payload-invalid partial as a terminal warning and still releases the lease", async () => {
    const updates: unknown[] = [];
    const releases: string[] = [];
    const result = scrapeResult({
      complete: false,
      emptyResultConfirmed: false,
      diagnostics: [
        { category: "payload_invalid", message: "Adapter output was partial", retryable: false },
      ],
    });
    const handler = createScraperIngestHandler(
      ingestDependencies({
        ingestBrowserResult: async (input) => {
          expect(input.sourceScan).toMatchObject({ complete: false, status: "warning" });
          return { sourceScan: { id: "scan" }, summary: ingestSummary };
        },
        updateSource: async (id, patch) => {
          updates.push({ id, patch });
          return source(patch);
        },
        releaseSourceLease: async (id) => {
          releases.push(id);
        },
      }),
    );

    const response = await handler(
      post("/api/internal/scraper/ingest", { scanRunId: RUN_ID, sourceId: SOURCE_ID, result }),
    );

    expect(response.status).toBe(200);
    expect(updates[0]).toMatchObject({
      patch: { status: "warning", consecutiveFailures: 1, consecutiveBudgetFailures: 0 },
    });
    expect(updates[0]).not.toHaveProperty("patch.lastSucceededAt");
    expect(releases).toEqual([SOURCE_ID]);
  });

  it("maps an authoritative inactive-lease ingestion conflict to 409 without mutating source state", async () => {
    const updateSource = vi.fn(ingestDependencies().updateSource);
    const releaseSourceLease = vi.fn(ingestDependencies().releaseSourceLease);
    const handler = createScraperIngestHandler(
      ingestDependencies({
        ingestBrowserResult: async () => {
          throw new BrowserIngestionConflictError("source_lease_inactive");
        },
        updateSource,
        releaseSourceLease,
      }),
    );

    const response = await handler(
      post("/api/internal/scraper/ingest", {
        scanRunId: RUN_ID,
        sourceId: SOURCE_ID,
        result: scrapeResult(),
      }),
    );

    expect(response.status).toBe(409);
    expect(await responseJson(response)).toEqual({
      error: { code: "conflict", message: "Request conflicts with current state" },
    });
    expect(updateSource).not.toHaveBeenCalled();
    expect(releaseSourceLease).not.toHaveBeenCalled();
  });

  it("records a safe terminal failure after atomic ingestion rollback, updates health, and releases", async () => {
    const order: string[] = [];
    const fallbackScans: unknown[] = [];
    const handler = createScraperIngestHandler(
      ingestDependencies({
        ingestBrowserResult: async () => {
          order.push("ingest");
          throw new Error("database detail that must remain private");
        },
        recordSourceScan: async (input) => {
          order.push("fallback-scan");
          fallbackScans.push(input);
          return { id: "fallback" };
        },
        updateSource: async (_id, patch) => {
          order.push("health");
          return source(patch);
        },
        releaseSourceLease: async () => {
          order.push("release");
        },
      }),
    );

    const response = await handler(
      post("/api/internal/scraper/ingest", {
        scanRunId: RUN_ID,
        sourceId: SOURCE_ID,
        result: scrapeResult(),
      }),
    );

    expect(response.status).toBe(500);
    expect(await responseJson(response)).toEqual({
      error: { code: "internal_error", message: "Internal server error" },
    });
    expect(order).toEqual(["ingest", "fallback-scan", "health", "release"]);
    expect(fallbackScans[0]).toMatchObject({
      scanRunId: RUN_ID,
      sourceId: SOURCE_ID,
      complete: false,
      status: "warning",
      diagnostics: [{ category: "unexpected_error", message: "Browser ingestion failed" }],
    });
  });

  it("rejects mismatched envelope and result source IDs before repository access", async () => {
    const findSource = vi.fn(ingestDependencies().findSource);
    const handler = createScraperIngestHandler(ingestDependencies({ findSource }));

    const response = await handler(
      post("/api/internal/scraper/ingest", {
        scanRunId: RUN_ID,
        sourceId: SOURCE_ID,
        result: scrapeResult({ sourceId: OTHER_SOURCE_ID }),
      }),
    );

    expect(response.status).toBe(400);
    expect(findSource).not.toHaveBeenCalled();
  });
});

describe("POST /api/internal/scraper/complete", () => {
  const body = {
    scanRunId: RUN_ID,
    finishedAt: "2026-08-26T12:00:04.000Z",
    workerSummary: { succeeded: 99, failed: 42, durationMs: 4_000 },
  };

  it("preserves the terminal result, finalizes its immediate batch, then processes the durable outbox", async () => {
    const calls: Array<{ operation: string; input: unknown }> = [];
    const handler = createScraperCompleteHandler(
      completeDependencies({
        completeScanRun: async (input) => {
          calls.push({ operation: "complete", input });
          return {
            finalized: true,
            run: scanRun({ status: "partial", finishedAt: new Date(body.finishedAt) }),
          };
        },
        finalizeImmediateBatch: async (scanRunId) => {
          calls.push({ operation: "finalize", input: scanRunId });
        },
        hasImmediateNotification: async (scanRunId) => {
          calls.push({ operation: "queued", input: scanRunId });
          return true;
        },
        processNotificationOutbox: async (now) => {
          calls.push({ operation: "process", input: now });
          return { claimed: 1, delivered: 1, failed: 0 };
        },
      }),
    );

    const response = await handler(post("/api/internal/scraper/complete", body));

    expect(response.status).toBe(200);
    expect(await responseJson(response)).toEqual({ finalized: true, notificationQueued: true });
    expect(calls).toEqual([
      {
        operation: "complete",
        input: { scanRunId: RUN_ID, finishedAt: new Date(body.finishedAt) },
      },
      { operation: "finalize", input: RUN_ID },
      { operation: "queued", input: RUN_ID },
      { operation: "process", input: new Date("2026-08-26T12:00:05.000Z") },
    ]);
  });

  it("returns the same successful response after a duplicate or stale finalizer already won", async () => {
    let calls = 0;
    const handler = createScraperCompleteHandler(
      completeDependencies({
        completeScanRun: async () => ({
          finalized: calls++ === 0,
          run: scanRun({
            status: "partial",
            finishedAt: new Date(body.finishedAt),
            summary: { staleFinalized: true },
          }),
        }),
      }),
    );

    const first = await handler(post("/api/internal/scraper/complete", body));
    const duplicate = await handler(post("/api/internal/scraper/complete", body));

    expect(await responseJson(first)).toEqual({ finalized: true, notificationQueued: true });
    expect(await responseJson(duplicate)).toEqual({ finalized: true, notificationQueued: true });
  });
});

function lightweightDependencies(
  overrides: Partial<LightweightCronDependencies> = {},
): LightweightCronDependencies {
  return {
    secret: CRON_SECRET,
    now: () => morning,
    finalizeStaleRuns: async () => ({ finalizedRunIds: [], queuedOutboxIds: [] }),
    runLightweightScan: async (input) => ({
      scanRunId: RUN_ID,
      skipped: false,
      sourcesSucceeded: 1,
      sourcesFailed: 0,
      newApplyNowJobIds: [JOB_ID],
      newGoalJobIds: [],
      slot: input.slot,
    }),
    finalizeImmediateBatch: async () => undefined,
    processNotificationOutbox: async () => ({ claimed: 1, delivered: 1, failed: 0 }),
    ...overrides,
  };
}

function digestDependencies(
  overrides: Partial<DigestCronDependencies> = {},
): DigestCronDependencies {
  return {
    secret: CRON_SECRET,
    now: () => digestTime,
    finalizeStaleRuns: async () => ({ finalizedRunIds: [], queuedOutboxIds: [] }),
    buildAndQueueDigest: async () => ({ outboxId: "60000000-0000-4000-8000-000000000001" }),
    processNotificationOutbox: async () => ({ claimed: 1, delivered: 1, failed: 0 }),
    ...overrides,
  };
}

describe("protected cron routes", () => {
  it("authorizes before reading the clock or checking a Denver slot", async () => {
    const now = vi.fn(() => morning);
    const stale = vi.fn(lightweightDependencies().finalizeStaleRuns);
    const handler = createLightweightCronHandler(
      lightweightDependencies({ now, finalizeStaleRuns: stale }),
    );

    const response = await handler(
      cron("/api/cron/scan-lightweight?slot=morning-scan&offset=mdt", "wrong-secret"),
    );

    expect(response.status).toBe(401);
    expect(now).not.toHaveBeenCalled();
    expect(stale).not.toHaveBeenCalled();
  });

  it.each([
    [
      "lightweight scan",
      createLightweightCronHandler(
        lightweightDependencies({ now: () => new Date("2026-08-26T13:00:00.000Z") }),
      ),
      "/api/cron/scan-lightweight?slot=morning-scan&offset=mst",
    ],
    [
      "digest",
      createDigestCronHandler(
        digestDependencies({ now: () => new Date("2026-08-27T01:00:00.000Z") }),
      ),
      "/api/cron/digest?slot=daily-digest&offset=mst",
    ],
  ])(
    "returns the exact outside-slot response for a duplicate %s invocation",
    async (_label, handler, path) => {
      const response = await handler(cron(path));

      expect(response.status).toBe(200);
      expect(await responseJson(response)).toEqual({
        skipped: true,
        reason: "outside_local_slot",
      });
    },
  );

  it("performs no stale finalization, scan, or delivery work outside the scan slot", async () => {
    const finalizeStaleRuns = vi.fn(lightweightDependencies().finalizeStaleRuns);
    const runLightweightScan = vi.fn(lightweightDependencies().runLightweightScan);
    const finalizeImmediateBatch = vi.fn(lightweightDependencies().finalizeImmediateBatch);
    const processNotificationOutbox = vi.fn(lightweightDependencies().processNotificationOutbox);
    const handler = createLightweightCronHandler(
      lightweightDependencies({
        now: () => new Date("2026-08-26T13:00:00.000Z"),
        finalizeStaleRuns,
        runLightweightScan,
        finalizeImmediateBatch,
        processNotificationOutbox,
      }),
    );

    const response = await handler(cron("/api/cron/scan-lightweight"));

    expect(await responseJson(response)).toEqual({
      skipped: true,
      reason: "outside_local_slot",
    });
    expect(finalizeStaleRuns).not.toHaveBeenCalled();
    expect(runLightweightScan).not.toHaveBeenCalled();
    expect(finalizeImmediateBatch).not.toHaveBeenCalled();
    expect(processNotificationOutbox).not.toHaveBeenCalled();
  });

  it("performs no stale finalization, digest, or delivery work outside the digest slot", async () => {
    const finalizeStaleRuns = vi.fn(digestDependencies().finalizeStaleRuns);
    const buildAndQueueDigest = vi.fn(digestDependencies().buildAndQueueDigest);
    const processNotificationOutbox = vi.fn(digestDependencies().processNotificationOutbox);
    const handler = createDigestCronHandler(
      digestDependencies({
        now: () => new Date("2026-08-27T01:00:00.000Z"),
        finalizeStaleRuns,
        buildAndQueueDigest,
        processNotificationOutbox,
      }),
    );

    const response = await handler(cron("/api/cron/digest"));

    expect(await responseJson(response)).toEqual({
      skipped: true,
      reason: "outside_local_slot",
    });
    expect(finalizeStaleRuns).not.toHaveBeenCalled();
    expect(buildAndQueueDigest).not.toHaveBeenCalled();
    expect(processNotificationOutbox).not.toHaveBeenCalled();
  });

  it("finalizes stale runs before the server-derived scan slot, then finalizes and delivers notifications", async () => {
    const order: string[] = [];
    const slots: string[] = [];
    const handler = createLightweightCronHandler(
      lightweightDependencies({
        now: () => evening,
        finalizeStaleRuns: async () => {
          order.push("stale");
          return { finalizedRunIds: [], queuedOutboxIds: [] };
        },
        runLightweightScan: async (input) => {
          order.push("scan");
          slots.push(input.slot);
          return {
            scanRunId: RUN_ID,
            skipped: false,
            sourcesSucceeded: 1,
            sourcesFailed: 0,
            newApplyNowJobIds: [JOB_ID],
            newGoalJobIds: [],
          };
        },
        finalizeImmediateBatch: async () => {
          order.push("immediate");
        },
        processNotificationOutbox: async () => {
          order.push("outbox");
          return { claimed: 1, delivered: 1, failed: 0 };
        },
      }),
    );

    const response = await handler(
      cron("/api/cron/scan-lightweight?slot=morning-scan&offset=attacker-controlled"),
    );

    expect(response.status).toBe(200);
    expect(order).toEqual(["stale", "scan", "immediate", "outbox"]);
    expect(slots).toEqual(["evening-scan"]);
  });

  it("finalizes stale browser runs before queueing the digest and processing the outbox", async () => {
    const order: string[] = [];
    const handler = createDigestCronHandler(
      digestDependencies({
        finalizeStaleRuns: async () => {
          order.push("stale");
          return { finalizedRunIds: [], queuedOutboxIds: [] };
        },
        buildAndQueueDigest: async () => {
          order.push("digest");
          return { outboxId: "60000000-0000-4000-8000-000000000001" };
        },
        processNotificationOutbox: async () => {
          order.push("outbox");
          return { claimed: 1, delivered: 1, failed: 0 };
        },
      }),
    );

    const response = await handler(cron("/api/cron/digest?slot=daily-digest&offset=mdt"));

    expect(response.status).toBe(200);
    expect(order).toEqual(["stale", "digest", "outbox"]);
  });
});

describe("durable browser completion boundary", () => {
  beforeAll(applyMigrations);
  beforeEach(truncateAll);
  afterAll(() => testDb.close());

  it("coexists with the bare Vercel schedule key and reuses one browser run on duplicates", async () => {
    const vercel = await createScanRun(testDb, {
      idempotencyKey: "morning-scan:2026-08-26",
      runtime: "vercel",
      trigger: "schedule",
      slot: "morning-scan",
      localDate: "2026-08-26",
      startedAt: morning,
      expectedSources: 0,
    });
    const handler = createScraperSourcesHandler(
      sourceDependencies({
        createScanRun: (input) => createScanRun(testDb, input),
        leaseSources: (input) => leaseSources(testDb, input),
      }),
    );

    const first = await handler(post("/api/internal/scraper/sources", { trigger: "schedule" }));
    const duplicate = await handler(post("/api/internal/scraper/sources", { trigger: "schedule" }));
    const firstBody = (await responseJson(first)) as { scanRunId: string; sources: unknown[] };

    expect(first.status).toBe(200);
    expect(firstBody.sources).toEqual([]);
    expect(firstBody.scanRunId).not.toBe(vercel.run.id);
    expect(await responseJson(duplicate)).toEqual(firstBody);
    await expect(
      createScanRun(testDb, {
        idempotencyKey: "browser:morning-scan:2026-08-26",
        runtime: "github_actions",
        trigger: "schedule",
        slot: "morning-scan",
        localDate: "2026-08-26",
        startedAt: morning,
        expectedSources: 0,
      }),
    ).resolves.toMatchObject({ created: false, run: { id: firstBody.scanRunId } });
  });

  it("derives partial status and source counts from durable assignments and source scans", async () => {
    const company = await createCompany(testDb, { name: "Durable Browser", kind: "standard" });
    const first = await createSource(testDb, {
      companyId: company.id,
      name: "First",
      url: "https://example.com/first",
      adapterType: "playwright",
      runtime: "github_actions",
    });
    const second = await createSource(testDb, {
      companyId: company.id,
      name: "Second",
      url: "https://example.com/second",
      adapterType: "playwright",
      runtime: "github_actions",
    });
    const { run } = await createScanRun(testDb, {
      idempotencyKey: "browser:durable-completion",
      runtime: "github_actions",
      trigger: "manual",
      slot: "manual",
      startedAt: morning,
      expectedSources: 0,
    });
    await leaseSources(testDb, {
      runtime: "github_actions",
      scanRunId: run.id,
      limit: 100,
      now: morning,
      leaseMs: 300_000,
    });
    for (const [index, sourceRow] of [first, second].entries()) {
      await recordSourceScan(testDb, {
        scanRunId: run.id,
        sourceId: sourceRow.id,
        adapterType: sourceRow.adapterType,
        startedAt: morning,
        finishedAt: new Date(morning.getTime() + 1_000),
        durationMs: 1_000,
        observedCount: 0,
        complete: index === 0,
        status: index === 0 ? "healthy" : "warning",
        diagnostics: [],
      });
    }

    const completed = await completeBrowserScanRun(testDb, {
      id: run.id,
      finishedAt: new Date(morning.getTime() + 2_000),
    });

    expect(completed).toMatchObject({
      finalized: true,
      run: {
        status: "partial",
        expectedSources: 2,
        completedSources: 2,
        summary: { sourcesSucceeded: 1, sourcesFailed: 1 },
      },
    });
  });

  it("preserves the first durable terminal outcome on duplicate completion", async () => {
    const { run } = await createScanRun(testDb, {
      idempotencyKey: "browser:duplicate-completion",
      runtime: "github_actions",
      trigger: "manual",
      slot: "manual",
      startedAt: morning,
      expectedSources: 0,
    });
    const first = await completeBrowserScanRun(testDb, {
      id: run.id,
      finishedAt: new Date(morning.getTime() + 1_000),
    });
    const duplicate = await completeBrowserScanRun(testDb, {
      id: run.id,
      finishedAt: new Date(morning.getTime() + 9_000),
    });

    expect(first).toMatchObject({ finalized: true, run: { status: "complete" } });
    expect(duplicate).toEqual({ finalized: false, run: first.run });
  });
});
