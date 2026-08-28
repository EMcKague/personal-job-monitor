import {
  BROWSER_ASSIGNMENT_LEASE_MS,
  BROWSER_SOURCE_BUDGET_MS,
  LIGHTWEIGHT_SCAN_BUDGET_MS,
  type ScrapeResult,
} from "@job-monitor/core";
import {
  BrowserIngestionConflictError,
  completeBrowserScanRun,
  createCompany,
  createScanRun,
  createSource,
  finalizeStaleBrowserRun,
  ingestBrowserScrapeOutcome,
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
import { nextSourceHealth } from "../services/source-health";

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

async function settlePromises(turns = 10): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
}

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

function streamedPost(
  path: string,
  chunks: Uint8Array[],
  options: {
    secret?: string;
    contentLength?: string;
    cancelThrows?: boolean;
    errorAfterChunks?: number;
  } = {},
): { request: Request; state: { pulls: number; cancels: number } } {
  const state = { pulls: 0, cancels: 0 };
  let index = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        state.pulls += 1;
        if (options.errorAfterChunks === index) {
          controller.error(new Error("stream read failed"));
          return;
        }
        const chunk = chunks[index++];
        if (chunk) controller.enqueue(chunk);
        else controller.close();
      },
      cancel() {
        state.cancels += 1;
        if (options.cancelThrows) throw new Error("stream cancellation failed");
      },
    },
    { highWaterMark: 0 },
  );
  const headers: Record<string, string> = {
    authorization: `Bearer ${options.secret ?? SCRAPER_SECRET}`,
    "content-type": "application/json",
  };
  if (options.contentLength !== undefined) headers["content-length"] = options.contentLength;
  const request = new Request(`https://monitor.example.com${path}`, {
    method: "POST",
    headers,
    body,
    duplex: "half",
  } as RequestInit & { duplex: "half" });
  return { request, state };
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
    replaySources: async () => [],
    ...overrides,
  };
}

function ingestDependencies(
  overrides: Partial<ScraperIngestDependencies> = {},
): ScraperIngestDependencies {
  return {
    secret: SCRAPER_SECRET,
    now: () => new Date("2026-08-26T12:00:03.000Z"),
    processBrowserResult: async () => ingestSummary,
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

describe("bounded request body streaming", () => {
  const encoder = new TextEncoder();
  const smallLimit = 64 * 1024;

  it.each([
    ["without Content-Length", undefined],
    ["with a lying small Content-Length", "2"],
  ])("cancels immediately when a chunked small-route body overflows %s", async (_label, length) => {
    const createScanRun = vi.fn(sourceDependencies().createScanRun);
    const handler = createScraperSourcesHandler(sourceDependencies({ createScanRun }));
    const streamed = streamedPost(
      "/api/internal/scraper/sources",
      [new Uint8Array(40 * 1024).fill(0x20), new Uint8Array(30 * 1024).fill(0x20)],
      { ...(length === undefined ? {} : { contentLength: length }) },
    );

    const response = await handler(streamed.request);

    expect(response.status).toBe(400);
    expect(streamed.state).toEqual({ pulls: 2, cancels: 1 });
    expect(createScanRun).not.toHaveBeenCalled();
  });

  it("counts multibyte UTF-8 chunks by raw bytes and cancels before parsing", async () => {
    const body = encoder.encode(JSON.stringify({ trigger: "manual", padding: "é".repeat(35_000) }));
    expect(body.byteLength).toBeGreaterThan(smallLimit);
    const handler = createScraperSourcesHandler(sourceDependencies());
    const streamed = streamedPost("/api/internal/scraper/sources", [body]);

    const response = await handler(streamed.request);

    expect(response.status).toBe(400);
    expect(streamed.state.cancels).toBe(1);
  });

  it("accepts a valid JSON request at the exact raw-byte boundary", async () => {
    const json = encoder.encode(JSON.stringify({ trigger: "manual" }));
    const body = new Uint8Array(smallLimit).fill(0x20);
    body.set(json);
    const handler = createScraperSourcesHandler(
      sourceDependencies({ leaseSources: async () => [] }),
    );
    const streamed = streamedPost("/api/internal/scraper/sources", [body], {
      contentLength: String(smallLimit),
    });

    const response = await handler(streamed.request);

    expect(response.status).toBe(200);
    expect(await responseJson(response)).toEqual({ scanRunId: RUN_ID, sources: [] });
    expect(streamed.state.cancels).toBe(0);
  });

  it.each([
    ["invalid UTF-8", new Uint8Array([0x7b, 0x80, 0x7d])],
    ["invalid JSON", encoder.encode("{not-json")],
  ])("returns a safe 400 for %s within the limit", async (_label, body) => {
    const handler = createScraperSourcesHandler(sourceDependencies());
    const streamed = streamedPost("/api/internal/scraper/sources", [body]);

    const response = await handler(streamed.request);

    expect(response.status).toBe(400);
    expect(await responseJson(response)).toEqual({
      error: { code: "invalid_request", message: "Invalid request" },
    });
  });

  it("maps a stream read error to a safe 400", async () => {
    const handler = createScraperSourcesHandler(sourceDependencies());
    const streamed = streamedPost("/api/internal/scraper/sources", [], { errorAfterChunks: 0 });

    const response = await handler(streamed.request);

    expect(response.status).toBe(400);
    expect(await responseJson(response)).toEqual({
      error: { code: "invalid_request", message: "Invalid request" },
    });
  });

  it("keeps overflow a safe 400 when stream cancellation itself rejects", async () => {
    const handler = createScraperSourcesHandler(sourceDependencies());
    const streamed = streamedPost(
      "/api/internal/scraper/sources",
      [new Uint8Array(smallLimit + 1).fill(0x20)],
      { cancelThrows: true },
    );

    const response = await handler(streamed.request);

    expect(response.status).toBe(400);
    expect(streamed.state.cancels).toBe(1);
  });

  it("uses the 10 MiB ingest limit and cancels on the first overflowing chunk", async () => {
    const handler = createScraperIngestHandler(ingestDependencies());
    const streamed = streamedPost("/api/internal/scraper/ingest", [
      new Uint8Array(6 * 1024 * 1024).fill(0x20),
      new Uint8Array(5 * 1024 * 1024).fill(0x20),
    ]);

    const response = await handler(streamed.request);

    expect(response.status).toBe(400);
    expect(streamed.state).toEqual({ pulls: 2, cancels: 1 });
  });

  it("authorizes before accessing the request stream", async () => {
    const handler = createScraperSourcesHandler(sourceDependencies());
    const streamed = streamedPost(
      "/api/internal/scraper/sources",
      [encoder.encode(JSON.stringify({ trigger: "manual" }))],
      { secret: "wrong-secret" },
    );

    const response = await handler(streamed.request);

    expect(response.status).toBe(401);
    expect(streamed.state).toEqual({ pulls: 0, cancels: 0 });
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
          budgetMs: BROWSER_SOURCE_BUDGET_MS,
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
          leaseMs: BROWSER_ASSIGNMENT_LEASE_MS,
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

  it("replays only the existing run's outstanding assignments after a lost scheduled response", async () => {
    const leaseSources = vi.fn(async () => [source({ id: OTHER_SOURCE_ID })]);
    const replaySources = vi.fn(async () => [source()]);
    const handler = createScraperSourcesHandler(
      sourceDependencies({
        createScanRun: async (input) => ({
          created: false,
          run: scanRun({ idempotencyKey: input.idempotencyKey }),
        }),
        leaseSources,
        replaySources,
      }),
    );

    const response = await handler(
      post("/api/internal/scraper/sources", {
        trigger: "schedule",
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
          budgetMs: BROWSER_SOURCE_BUDGET_MS,
        },
      ],
    });
    expect(leaseSources).not.toHaveBeenCalled();
    expect(replaySources).toHaveBeenCalledWith({
      scanRunId: RUN_ID,
      requestedSourceId: SOURCE_ID,
      limit: 100,
      now: morning,
      leaseMs: BROWSER_ASSIGNMENT_LEASE_MS,
    });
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
  it("delegates the validated result to one atomic production boundary", async () => {
    const processBrowserResult = vi.fn(async () => ingestSummary);
    const handler = createScraperIngestHandler({
      secret: SCRAPER_SECRET,
      now: () => new Date("2026-08-26T12:00:03.000Z"),
      processBrowserResult,
    } as unknown as ScraperIngestDependencies);
    const result = scrapeResult();

    const response = await handler(
      post("/api/internal/scraper/ingest", { scanRunId: RUN_ID, sourceId: SOURCE_ID, result }),
    );

    expect(response.status).toBe(200);
    expect(await responseJson(response)).toEqual({ accepted: true, summary: ingestSummary });
    expect(processBrowserResult).toHaveBeenCalledOnce();
    expect(processBrowserResult).toHaveBeenCalledWith({
      scanRunId: RUN_ID,
      sourceId: SOURCE_ID,
      result,
      observedAt: new Date("2026-08-26T12:00:03.000Z"),
    });
  });

  it("strips a forged reserved outcome marker from a public diagnostic", async () => {
    const processBrowserResult = vi.fn(async () => ingestSummary);
    const handler = createScraperIngestHandler(ingestDependencies({ processBrowserResult }));
    const publicDiagnostic = {
      category: "unexpected_error" as const,
      message: "Browser ingestion failed",
      retryable: true,
    };
    const result = {
      ...scrapeResult(),
      complete: false,
      emptyResultConfirmed: false,
      diagnostics: [
        {
          ...publicDiagnostic,
          __jobMonitorInternal: {
            type: "browser_ingestion_terminal_failure",
            version: 1,
          },
        },
      ],
    };

    const response = await handler(
      post("/api/internal/scraper/ingest", {
        scanRunId: RUN_ID,
        sourceId: SOURCE_ID,
        result,
      }),
    );

    expect(response.status).toBe(200);
    expect(processBrowserResult).toHaveBeenCalledWith(
      expect.objectContaining({
        result: expect.objectContaining({ diagnostics: [publicDiagnostic] }),
      }),
    );
  });

  it("rejects a standalone internal outcome marker at the public schema boundary", async () => {
    const processBrowserResult = vi.fn(async () => ingestSummary);
    const handler = createScraperIngestHandler(ingestDependencies({ processBrowserResult }));
    const result = {
      ...scrapeResult(),
      complete: false,
      emptyResultConfirmed: false,
      diagnostics: [
        {
          __jobMonitorInternal: {
            type: "browser_ingestion_terminal_failure",
            version: 1,
          },
        },
      ],
    };

    const response = await handler(
      post("/api/internal/scraper/ingest", {
        scanRunId: RUN_ID,
        sourceId: SOURCE_ID,
        result,
      }),
    );

    expect(response.status).toBe(400);
    expect(await responseJson(response)).toEqual({
      error: { code: "invalid_request", message: "Invalid request" },
    });
    expect(processBrowserResult).not.toHaveBeenCalled();
  });

  it("maps an authoritative inactive-lease ingestion conflict to 409", async () => {
    const processBrowserResult = vi.fn(async () => {
      throw new BrowserIngestionConflictError("source_lease_inactive");
    });
    const handler = createScraperIngestHandler(ingestDependencies({ processBrowserResult }));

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
    expect(processBrowserResult).toHaveBeenCalledOnce();
  });

  it("does not expose an atomic ingestion failure", async () => {
    const processBrowserResult = vi.fn(async () => {
      throw new Error("database detail that must remain private");
    });
    const handler = createScraperIngestHandler(ingestDependencies({ processBrowserResult }));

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
    expect(processBrowserResult).toHaveBeenCalledOnce();
  });

  it("rejects mismatched envelope and result source IDs before the atomic boundary", async () => {
    const processBrowserResult = vi.fn(ingestDependencies().processBrowserResult);
    const handler = createScraperIngestHandler(ingestDependencies({ processBrowserResult }));

    const response = await handler(
      post("/api/internal/scraper/ingest", {
        scanRunId: RUN_ID,
        sourceId: SOURCE_ID,
        result: scrapeResult({ sourceId: OTHER_SOURCE_ID }),
      }),
    );

    expect(response.status).toBe(400);
    expect(processBrowserResult).not.toHaveBeenCalled();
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
    isScanRunTerminal: async () => true,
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

  it("uses a fresh clock value to process an outbox staged at scan completion", async () => {
    const finishedAt = new Date(morning.getTime() + 10_000);
    const now = vi.fn(() => finishedAt).mockReturnValueOnce(morning);
    const processedAt: Date[] = [];
    const handler = createLightweightCronHandler(
      lightweightDependencies({
        now,
        processNotificationOutbox: async (tailNow) => {
          processedAt.push(tailNow);
          return { claimed: 1, delivered: 1, failed: 0 };
        },
      }),
    );

    const response = await handler(cron("/api/cron/scan-lightweight"));

    expect(response.status).toBe(200);
    expect(now).toHaveBeenCalledTimes(2);
    expect(processedAt).toEqual([finishedAt]);
  });

  it("forwards the request cancellation signal into lightweight scan orchestration", async () => {
    let scanSignal: AbortSignal | undefined;
    let lifecycleSignal: AbortSignal | undefined;
    const handler = createLightweightCronHandler(
      lightweightDependencies({
        runLightweightScan: async (input) => {
          scanSignal = (input as typeof input & { signal?: AbortSignal }).signal;
          lifecycleSignal = input.lifecycleSignal;
          return {
            scanRunId: RUN_ID,
            skipped: false,
            sourcesSucceeded: 0,
            sourcesFailed: 0,
            newApplyNowJobIds: [],
            newGoalJobIds: [],
          };
        },
      }),
    );
    const controller = new AbortController();
    const request = new Request("https://monitor.example.com/api/cron/scan-lightweight", {
      headers: { authorization: `Bearer ${CRON_SECRET}` },
      signal: controller.signal,
    });

    const response = await handler(request);

    expect(response.status).toBe(200);
    expect(scanSignal).toBe(request.signal);
    expect(lifecycleSignal).toBeInstanceOf(AbortSignal);
    expect(lifecycleSignal).not.toBe(request.signal);
  });

  it("aborts a hanging notification tail at the total lightweight lifecycle deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(morning);
    let releaseOutbox: (() => void) | undefined;
    let outboxSignal: AbortSignal | undefined;
    let state: "pending" | "resolved" = "pending";
    const hangingOutbox = new Promise<void>((resolve) => {
      releaseOutbox = resolve;
    });
    const processNotificationOutbox = (async (_now: Date, options?: { signal?: AbortSignal }) => {
      outboxSignal = options?.signal;
      await hangingOutbox;
      return { claimed: 0, delivered: 0, failed: 0 };
    }) as unknown as LightweightCronDependencies["processNotificationOutbox"];
    const handler = createLightweightCronHandler(
      lightweightDependencies({ processNotificationOutbox }),
    );

    try {
      const running = handler(cron("/api/cron/scan-lightweight")).then((response) => {
        state = "resolved";
        return response;
      });
      await settlePromises();

      await vi.advanceTimersByTimeAsync(LIGHTWEIGHT_SCAN_BUDGET_MS);
      await settlePromises();

      expect(state).toBe("resolved");
      expect(outboxSignal?.aborted).toBe(true);
      await expect(running).resolves.toMatchObject({ status: 500 });
    } finally {
      releaseOutbox?.();
      vi.useRealTimers();
    }
  });

  it("repairs a terminal duplicate by finalizing its immediate batch before outbox processing", async () => {
    const order: string[] = [];
    const handler = createLightweightCronHandler(
      lightweightDependencies({
        runLightweightScan: async () => {
          order.push("scan");
          return {
            scanRunId: RUN_ID,
            skipped: true,
            sourcesSucceeded: 0,
            sourcesFailed: 0,
            newApplyNowJobIds: [],
            newGoalJobIds: [],
          };
        },
        isScanRunTerminal: async (scanRunId: string) => {
          order.push(`status:${scanRunId}`);
          return true;
        },
        finalizeImmediateBatch: async (scanRunId) => {
          order.push(`immediate:${scanRunId}`);
        },
        processNotificationOutbox: async () => {
          order.push("outbox");
          return { claimed: 1, delivered: 1, failed: 0 };
        },
      } as Partial<LightweightCronDependencies>),
    );

    const response = await handler(cron("/api/cron/scan-lightweight"));

    expect(response.status).toBe(200);
    expect(order).toEqual(["scan", `status:${RUN_ID}`, `immediate:${RUN_ID}`, "outbox"]);
  });

  it("does not finalize a still-running duplicate with partial events", async () => {
    const isScanRunTerminal = vi.fn(async () => false);
    const finalizeImmediateBatch = vi.fn(async () => undefined);
    const processNotificationOutbox = vi.fn(async () => ({
      claimed: 0,
      delivered: 0,
      failed: 0,
    }));
    const handler = createLightweightCronHandler(
      lightweightDependencies({
        runLightweightScan: async () => ({
          scanRunId: RUN_ID,
          skipped: true,
          sourcesSucceeded: 1,
          sourcesFailed: 0,
          newApplyNowJobIds: [JOB_ID],
          newGoalJobIds: [],
        }),
        isScanRunTerminal,
        finalizeImmediateBatch,
        processNotificationOutbox,
      } as Partial<LightweightCronDependencies>),
    );

    const response = await handler(cron("/api/cron/scan-lightweight"));

    expect(response.status).toBe(200);
    expect(isScanRunTerminal).toHaveBeenCalledWith(RUN_ID);
    expect(finalizeImmediateBatch).not.toHaveBeenCalled();
    expect(processNotificationOutbox).toHaveBeenCalledOnce();
  });

  it("treats an empty terminal duplicate as an idempotent finalization no-op", async () => {
    const finalizeImmediateBatch = vi.fn(async () => undefined);
    const handler = createLightweightCronHandler(
      lightweightDependencies({
        runLightweightScan: async () => ({
          scanRunId: RUN_ID,
          skipped: true,
          sourcesSucceeded: 0,
          sourcesFailed: 0,
          newApplyNowJobIds: [],
          newGoalJobIds: [],
        }),
        isScanRunTerminal: async () => true,
        finalizeImmediateBatch,
        processNotificationOutbox: async () => ({ claimed: 0, delivered: 0, failed: 0 }),
      } as Partial<LightweightCronDependencies>),
    );

    const response = await handler(cron("/api/cron/scan-lightweight"));

    expect(response.status).toBe(200);
    expect(finalizeImmediateBatch).toHaveBeenCalledWith(RUN_ID);
    expect(await responseJson(response)).toMatchObject({
      skipped: true,
      notifications: { claimed: 0, delivered: 0, failed: 0 },
    });
  });

  it("does not process outbox before terminal batch finalization succeeds and repairs on retry", async () => {
    const order: string[] = [];
    let attempts = 0;
    const handler = createLightweightCronHandler(
      lightweightDependencies({
        runLightweightScan: async () => ({
          scanRunId: RUN_ID,
          skipped: true,
          sourcesSucceeded: 0,
          sourcesFailed: 0,
          newApplyNowJobIds: [],
          newGoalJobIds: [],
        }),
        isScanRunTerminal: async () => true,
        finalizeImmediateBatch: async () => {
          order.push("immediate");
          attempts += 1;
          if (attempts === 1) throw new Error("outbox materialization failed");
        },
        processNotificationOutbox: async () => {
          order.push("outbox");
          return { claimed: 1, delivered: 1, failed: 0 };
        },
      } as Partial<LightweightCronDependencies>),
    );

    const first = await handler(cron("/api/cron/scan-lightweight"));
    const retry = await handler(cron("/api/cron/scan-lightweight"));

    expect(first.status).toBe(500);
    expect(retry.status).toBe(200);
    expect(order).toEqual(["immediate", "immediate", "outbox"]);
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

  it("accepts a later queued source result while the bounded browser worker can still run", async () => {
    const company = await createCompany(testDb, {
      name: "Late queued browser result",
      kind: "standard",
    });
    const sourceRow = await createSource(testDb, {
      companyId: company.id,
      name: "Late queued browser result jobs",
      url: "https://example.com/late-queued-browser-result",
      adapterType: "playwright",
      runtime: "github_actions",
    });
    const sourcesHandler = createScraperSourcesHandler(
      sourceDependencies({
        createScanRun: (input) => createScanRun(testDb, input),
        leaseSources: (input) => leaseSources(testDb, input),
      }),
    );
    const assigned = await sourcesHandler(
      post("/api/internal/scraper/sources", {
        trigger: "manual",
        requestedSourceId: sourceRow.id,
      }),
    );
    const body = (await responseJson(assigned)) as { scanRunId: string };
    const lateQueuedAt = new Date(morning.getTime() + 19 * 60_000);

    await expect(
      ingestBrowserScrapeOutcome(testDb, {
        scanRunId: body.scanRunId,
        sourceId: sourceRow.id,
        result: scrapeResult({ sourceId: sourceRow.id }),
        observedAt: lateQueuedAt,
        transitionHealth: nextSourceHealth,
      }),
    ).resolves.toMatchObject({
      outcome: "accepted",
      summary: { discovered: 0, inactivated: 0 },
    });
  });

  it("releases unprocessed assignments when browser completion terminalizes the run", async () => {
    const company = await createCompany(testDb, {
      name: "Browser completion lease release",
      kind: "standard",
    });
    const sourceRow = await createSource(testDb, {
      companyId: company.id,
      name: "Browser completion lease release jobs",
      url: "https://example.com/browser-completion-lease-release",
      adapterType: "playwright",
      runtime: "github_actions",
    });
    const sourcesHandler = createScraperSourcesHandler(
      sourceDependencies({
        createScanRun: (input) => createScanRun(testDb, input),
        leaseSources: (input) => leaseSources(testDb, input),
      }),
    );
    const assigned = await sourcesHandler(
      post("/api/internal/scraper/sources", {
        trigger: "manual",
        requestedSourceId: sourceRow.id,
      }),
    );
    const body = (await responseJson(assigned)) as { scanRunId: string };
    await completeBrowserScanRun(testDb, {
      id: body.scanRunId,
      finishedAt: new Date(morning.getTime() + 10_000),
    });
    const replacement = await createScanRun(testDb, {
      idempotencyKey: "browser:manual:after-completion",
      runtime: "github_actions",
      trigger: "manual",
      slot: "manual",
      startedAt: new Date(morning.getTime() + 11_000),
      expectedSources: 0,
    });

    await expect(
      leaseSources(testDb, {
        runtime: "github_actions",
        scanRunId: replacement.run.id,
        requestedSourceId: sourceRow.id,
        limit: 1,
        now: new Date(morning.getTime() + 11_000),
        leaseMs: 60_000,
      }),
    ).resolves.toMatchObject([{ id: sourceRow.id }]);
  });

  it("rejects an old result and makes its source reclaimable after stale finalization", async () => {
    const company = await createCompany(testDb, {
      name: "Expired browser assignment",
      kind: "standard",
    });
    const sourceRow = await createSource(testDb, {
      companyId: company.id,
      name: "Expired browser assignment jobs",
      url: "https://example.com/expired-browser-assignment",
      adapterType: "playwright",
      runtime: "github_actions",
    });
    const sourcesHandler = createScraperSourcesHandler(
      sourceDependencies({
        createScanRun: (input) => createScanRun(testDb, input),
        leaseSources: (input) => leaseSources(testDb, input),
      }),
    );
    const assigned = await sourcesHandler(
      post("/api/internal/scraper/sources", {
        trigger: "manual",
        requestedSourceId: sourceRow.id,
      }),
    );
    const body = (await responseJson(assigned)) as { scanRunId: string };
    const afterLeaseReserve = new Date(morning.getTime() + 21 * 60_000 + 1);

    await expect(
      finalizeStaleBrowserRun(testDb, {
        scanRunId: body.scanRunId,
        now: afterLeaseReserve,
      }),
    ).resolves.toMatchObject({ finalized: true });
    await expect(
      ingestBrowserScrapeOutcome(testDb, {
        scanRunId: body.scanRunId,
        sourceId: sourceRow.id,
        result: scrapeResult({ sourceId: sourceRow.id }),
        observedAt: afterLeaseReserve,
        transitionHealth: nextSourceHealth,
      }),
    ).rejects.toMatchObject({ code: "scan_already_finalized" });

    const replacement = await createScanRun(testDb, {
      idempotencyKey: "browser:manual:after-stale-finalization",
      runtime: "github_actions",
      trigger: "manual",
      slot: "manual",
      startedAt: afterLeaseReserve,
      expectedSources: 0,
    });
    await expect(
      leaseSources(testDb, {
        runtime: "github_actions",
        scanRunId: replacement.run.id,
        requestedSourceId: sourceRow.id,
        limit: 1,
        now: afterLeaseReserve,
        leaseMs: 60_000,
      }),
    ).resolves.toMatchObject([{ id: sourceRow.id }]);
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
