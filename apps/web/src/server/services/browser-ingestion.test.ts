import { randomUUID } from "node:crypto";
import type { ScrapedJob, ScrapeResult } from "@job-monitor/core";
import {
  BrowserIngestionConflictError,
  createCompany,
  createDatabase,
  createScanRun,
  createSource,
  finalizeStaleBrowserRun,
  finalizeStaleBrowserRunInTransaction,
  ingestBrowserScrapeOutcome,
  ingestBrowserScrapeOutcomeInTransaction,
  leaseSources,
  recordBrowserScrapeFailure,
  recordBrowserScrapeFailureInTransaction,
  type BrowserScrapeOutcomeInput,
} from "@job-monitor/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applyMigrations, testDb, truncateAll } from "../../../../../scripts/test-database";
import {
  jobEvents,
  jobs,
  jobVersions,
  notificationOutbox,
  sourceScans,
} from "../../../../../packages/db/src/schema";
import { createScraperIngestHandler } from "../http/routes";
import { processBrowserScrapeResult, type BrowserIngestionOperations } from "./browser-ingestion";
import { nextSourceHealth } from "./source-health";

const observedAt = new Date("2026-08-26T12:00:03.000Z");
const staleNow = new Date("2026-08-26T12:21:00.000Z");
const scraperSecret = "browser-ingestion-test-secret-000000";
const internalFailureMarker = {
  __jobMonitorInternal: {
    type: "browser_ingestion_terminal_failure",
    version: 1,
  },
};

beforeAll(applyMigrations);
beforeEach(truncateAll);
afterAll(() => testDb.close());

function softwareJob(overrides: Partial<ScrapedJob> = {}): ScrapedJob {
  return {
    sourceJobId: "software-123",
    canonicalUrl: "https://jobs.example.com/software-123",
    title: "Senior Software Engineer",
    locations: [{ label: "Denver, Colorado", city: "Denver", region: "Colorado", country: "US" }],
    remoteStatus: "hybrid",
    compensation: null,
    compensationText: null,
    descriptionHtml: "<p>Build reliable software.</p>",
    descriptionText: "Build reliable software.",
    sourcePostedAt: null,
    sourceUpdatedAt: null,
    sourceValidThrough: null,
    ...overrides,
  };
}

function scrapeResult(sourceId: string, overrides: Partial<ScrapeResult> = {}): ScrapeResult {
  return {
    sourceId,
    adapterVersion: "browser-v1",
    startedAt: "2026-08-26T12:00:01.000Z",
    finishedAt: "2026-08-26T12:00:02.000Z",
    complete: true,
    emptyResultConfirmed: false,
    jobs: [softwareJob()],
    diagnostics: [],
    ...overrides,
  };
}

async function browserFixture(
  label: string,
  options: {
    runStartedAt?: Date;
    leaseAt?: Date;
    leaseMs?: number;
    sourceStatus?: "healthy" | "warning" | "failing";
    consecutiveFailures?: number;
    consecutiveBudgetFailures?: number;
  } = {},
) {
  const company = await createCompany(testDb, { name: label, kind: "standard" });
  const source = await createSource(testDb, {
    companyId: company.id,
    name: `${label} jobs`,
    url: `https://careers.example.com/${randomUUID()}`,
    adapterType: "playwright",
    runtime: "github_actions",
    status: options.sourceStatus ?? "healthy",
  });
  if (
    options.consecutiveFailures !== undefined ||
    options.consecutiveBudgetFailures !== undefined
  ) {
    await testDb.$client`
      update sources
      set consecutive_failures = ${options.consecutiveFailures ?? 0},
          consecutive_budget_failures = ${options.consecutiveBudgetFailures ?? 0}
      where id = ${source.id}::uuid
    `;
  }
  const { run } = await createScanRun(testDb, {
    idempotencyKey: `browser-outcome:${randomUUID()}`,
    runtime: "github_actions",
    trigger: "manual",
    slot: "manual",
    startedAt: options.runStartedAt ?? new Date("2026-08-26T12:00:00.000Z"),
    expectedSources: 0,
  });
  const leased = await leaseSources(testDb, {
    runtime: "github_actions",
    scanRunId: run.id,
    requestedSourceId: source.id,
    limit: 1,
    now: options.leaseAt ?? new Date("2026-08-26T12:00:00.000Z"),
    leaseMs: options.leaseMs ?? 300_000,
  });
  expect(leased.map(({ id }) => id)).toEqual([source.id]);
  return { company, source, run };
}

async function loadSource(id: string) {
  const stored = await testDb.query.sources.findFirst({
    where: (table, { eq }) => eq(table.id, id),
  });
  if (!stored) throw new Error(`source fixture not found: ${id}`);
  return stored;
}

function outcomeInput(
  fixture: Awaited<ReturnType<typeof browserFixture>>,
  result: ScrapeResult = scrapeResult(fixture.source.id),
): BrowserScrapeOutcomeInput {
  return {
    scanRunId: fixture.run.id,
    sourceId: fixture.source.id,
    result,
    observedAt,
    transitionHealth: nextSourceHealth,
  };
}

function createPeerDatabase() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is required");
  return createDatabase(url);
}

function ingestRequest(input: BrowserScrapeOutcomeInput): Request {
  return new Request("https://monitor.example.com/api/internal/scraper/ingest", {
    method: "POST",
    headers: {
      authorization: `Bearer ${scraperSecret}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      scanRunId: input.scanRunId,
      sourceId: input.sourceId,
      result: input.result,
    }),
  });
}

async function waitForBlockedScanQuery(observer: ReturnType<typeof createDatabase>) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const [row] = await observer.$client<{ blocked: number }[]>`
      select count(*)::int as blocked
      from pg_stat_activity
      where datname = current_database()
        and wait_event_type = 'Lock'
        and query like '%scan_runs%'
    `;
    if ((row?.blocked ?? 0) > 0) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out waiting for scan row lock contention");
}

describe("atomic browser scrape outcome", () => {
  it("commits accepted ingestion, health, and owner-fenced release together and replays a stable summary", async () => {
    const fixture = await browserFixture("Atomic accepted", {
      sourceStatus: "failing",
      consecutiveFailures: 4,
      consecutiveBudgetFailures: 2,
    });
    const input = outcomeInput(fixture);

    const first = await processBrowserScrapeResult(testDb, input);
    const duplicate = await processBrowserScrapeResult(testDb, input);

    expect(duplicate).toEqual(first);
    expect(first).toMatchObject({
      discovered: 1,
      updated: 0,
      inactivated: 0,
      reactivated: 0,
      newGoalJobIds: [],
    });
    expect(first.newApplyNowJobIds).toHaveLength(1);
    expect(await testDb.$count(sourceScans)).toBe(1);
    expect(await testDb.$count(jobs)).toBe(1);
    expect(await testDb.$count(jobVersions)).toBe(1);
    expect(await testDb.$count(jobEvents)).toBe(1);
    const storedSource = await loadSource(fixture.source.id);
    expect(storedSource).toMatchObject({
      status: "healthy",
      consecutiveFailures: 0,
      consecutiveBudgetFailures: 0,
      lastAttemptedAt: new Date("2026-08-26T12:00:01.000Z"),
      lastSucceededAt: observedAt,
      lastJobCount: 1,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
  });

  it("returns the same deterministically ordered durable summary on the initial response and replay", async () => {
    const fixture = await browserFixture("Stable accepted summary");
    const result = scrapeResult(fixture.source.id, {
      jobs: Array.from({ length: 8 }, (_, index) =>
        softwareJob({
          sourceJobId: `software-${index}`,
          canonicalUrl: `https://jobs.example.com/software-${index}`,
        }),
      ),
    });
    const input = outcomeInput(fixture, result);

    const first = await processBrowserScrapeResult(testDb, input);
    const duplicate = await processBrowserScrapeResult(testDb, input);

    expect(first.newApplyNowJobIds).toEqual([...first.newApplyNowJobIds].sort());
    expect(duplicate).toEqual(first);
  });

  it("commits a partial adapter result as a terminal warning and releases its lease", async () => {
    const fixture = await browserFixture("Atomic partial");
    const result = scrapeResult(fixture.source.id, {
      complete: false,
      emptyResultConfirmed: false,
      jobs: [],
      diagnostics: [
        { category: "payload_invalid", message: "Adapter output was partial", retryable: false },
      ],
    });

    const summary = await processBrowserScrapeResult(testDb, outcomeInput(fixture, result));

    expect(summary).toEqual({
      discovered: 0,
      updated: 0,
      inactivated: 0,
      reactivated: 0,
      newApplyNowJobIds: [],
      newGoalJobIds: [],
    });
    const [scan] = await testDb.select().from(sourceScans);
    const storedSource = await loadSource(fixture.source.id);
    expect(scan).toMatchObject({ complete: false, status: "warning" });
    expect(storedSource).toMatchObject({
      status: "warning",
      consecutiveFailures: 1,
      consecutiveBudgetFailures: 0,
      lastSucceededAt: null,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
  });

  it("durably advances the repeated browser-budget guard and replays without double counting", async () => {
    const fixture = await browserFixture("Atomic budget timeout", {
      sourceStatus: "warning",
      consecutiveFailures: 1,
      consecutiveBudgetFailures: 1,
    });
    const result = scrapeResult(fixture.source.id, {
      complete: false,
      emptyResultConfirmed: false,
      jobs: [],
      diagnostics: [
        {
          category: "time_budget_exceeded",
          message: "The browser source exceeded its time budget.",
          retryable: false,
        },
      ],
    });
    const input = outcomeInput(fixture, result);

    const first = await processBrowserScrapeResult(testDb, input);
    const replay = await processBrowserScrapeResult(testDb, input);

    expect(replay).toEqual(first);
    expect(await testDb.$count(sourceScans)).toBe(1);
    const storedSource = await loadSource(fixture.source.id);
    expect(storedSource).toMatchObject({
      status: "cost_blocked",
      active: true,
      consecutiveFailures: 2,
      consecutiveBudgetFailures: 2,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
  });

  it("keeps a worker diagnostic matching failure prose accepted across sequential and concurrent HTTP replay", async () => {
    const fixture = await browserFixture("Worker prose collision");
    const result = scrapeResult(fixture.source.id, {
      complete: false,
      emptyResultConfirmed: false,
      jobs: [],
      diagnostics: [
        {
          category: "unexpected_error",
          message: "Browser ingestion failed",
          retryable: true,
        },
      ],
    });
    const input = outcomeInput(fixture, result);
    const handler = createScraperIngestHandler({
      secret: scraperSecret,
      now: () => observedAt,
      processBrowserResult: (accepted) => processBrowserScrapeResult(testDb, accepted),
    });

    const first = await handler(ingestRequest(input));
    const sequential = await handler(ingestRequest(input));
    const concurrent = await Promise.all([
      handler(ingestRequest(input)),
      handler(ingestRequest(input)),
    ]);

    const expected = {
      accepted: true,
      summary: {
        discovered: 0,
        updated: 0,
        inactivated: 0,
        reactivated: 0,
        newApplyNowJobIds: [],
        newGoalJobIds: [],
      },
    };
    expect(first.status).toBe(200);
    expect(sequential.status).toBe(200);
    expect(concurrent.map(({ status }) => status)).toEqual([200, 200]);
    expect(await first.json()).toEqual(expected);
    expect(await sequential.json()).toEqual(expected);
    await expect(Promise.all(concurrent.map((response) => response.json()))).resolves.toEqual([
      expected,
      expected,
    ]);
    expect(await testDb.$count(sourceScans)).toBe(1);
    const [scan] = await testDb.select().from(sourceScans);
    expect(scan?.diagnostics).toEqual(result.diagnostics);
    const storedSource = await loadSource(fixture.source.id);
    expect(storedSource).toMatchObject({
      status: "warning",
      consecutiveFailures: 1,
      leaseOwner: null,
    });
  });

  it("sanitizes a forged reserved marker from direct accepted input before durable replay", async () => {
    const fixture = await browserFixture("Direct marker forgery");
    const publicDiagnostic = {
      category: "payload_invalid" as const,
      message: "Adapter output was partial",
      retryable: false,
    };
    const result = scrapeResult(fixture.source.id, {
      complete: false,
      emptyResultConfirmed: false,
      jobs: [],
      diagnostics: [{ ...publicDiagnostic, ...internalFailureMarker }],
    } as Partial<ScrapeResult>);
    const input = outcomeInput(fixture, result);

    const first = await processBrowserScrapeResult(testDb, input);
    const duplicate = await processBrowserScrapeResult(testDb, input);

    expect(duplicate).toEqual(first);
    const [scan] = await testDb.select().from(sourceScans);
    expect(scan?.diagnostics).toEqual([publicDiagnostic]);
  });

  it("rolls back accepted jobs on a health cleanup failure, then atomically records one terminal failure", async () => {
    const fixture = await browserFixture("Cleanup rollback");
    const operations: BrowserIngestionOperations = {
      ingestAccepted: (db, input) =>
        ingestBrowserScrapeOutcome(db, {
          ...input,
          transitionHealth: (healthInput) => ({
            ...nextSourceHealth(healthInput),
            consecutiveFailures: -1,
          }),
        }),
      recordFailure: recordBrowserScrapeFailure,
    };

    await expect(
      processBrowserScrapeResult(testDb, outcomeInput(fixture), operations),
    ).rejects.toThrow();

    expect(await testDb.$count(sourceScans)).toBe(1);
    expect(await testDb.$count(jobs)).toBe(0);
    expect(await testDb.$count(jobVersions)).toBe(0);
    expect(await testDb.$count(jobEvents)).toBe(0);
    const [scan] = await testDb.select().from(sourceScans);
    const storedSource = await loadSource(fixture.source.id);
    expect(scan).toMatchObject({
      complete: false,
      status: "warning",
      diagnostics: [
        {
          category: "unexpected_error",
          message: "Browser ingestion failed",
          retryable: true,
        },
        internalFailureMarker,
      ],
    });
    expect(storedSource).toMatchObject({
      status: "warning",
      consecutiveFailures: 1,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
  });

  it("rolls back a failed terminal outcome entirely when its health update fails", async () => {
    const fixture = await browserFixture("Failure rollback");
    const original = new Error("accepted transaction failed");
    const operations: BrowserIngestionOperations = {
      ingestAccepted: async () => {
        throw original;
      },
      recordFailure: (db, input) =>
        recordBrowserScrapeFailure(db, {
          ...input,
          transitionHealth: (healthInput) => ({
            ...nextSourceHealth(healthInput),
            consecutiveFailures: -1,
          }),
        }),
    };

    await expect(
      processBrowserScrapeResult(testDb, outcomeInput(fixture), operations),
    ).rejects.toBe(original);

    expect(await testDb.$count(sourceScans)).toBe(0);
    const storedSource = await loadSource(fixture.source.id);
    expect(storedSource).toMatchObject({
      status: "healthy",
      consecutiveFailures: 0,
      leaseOwner: fixture.run.id,
    });
  });

  it("does no mutation when a terminal run owns the historical lease", async () => {
    const fixture = await browserFixture("Terminal fence");
    await testDb.$client`
      update scan_runs
      set status = 'failed', finished_at = ${observedAt.toISOString()}::timestamptz
      where id = ${fixture.run.id}::uuid
    `;

    await expect(processBrowserScrapeResult(testDb, outcomeInput(fixture))).rejects.toMatchObject({
      code: "scan_already_finalized",
    });

    expect(await testDb.$count(sourceScans)).toBe(0);
    expect(await testDb.$count(jobs)).toBe(0);
    const storedSource = await loadSource(fixture.source.id);
    expect(storedSource).toMatchObject({
      status: "healthy",
      consecutiveFailures: 0,
      leaseOwner: fixture.run.id,
    });
  });

  it("does no mutation and cannot steal a source reclaimed by another run", async () => {
    const fixture = await browserFixture("Reclaimed fence", { leaseMs: 1_000 });
    const { run: replacementRun } = await createScanRun(testDb, {
      idempotencyKey: `replacement:${randomUUID()}`,
      runtime: "github_actions",
      trigger: "manual",
      slot: "manual",
      startedAt: new Date("2026-08-26T12:00:02.000Z"),
      expectedSources: 0,
    });
    await leaseSources(testDb, {
      runtime: "github_actions",
      scanRunId: replacementRun.id,
      requestedSourceId: fixture.source.id,
      limit: 1,
      now: new Date("2026-08-26T12:00:02.000Z"),
      leaseMs: 300_000,
    });

    await expect(processBrowserScrapeResult(testDb, outcomeInput(fixture))).rejects.toMatchObject({
      code: "source_lease_inactive",
    });

    expect(await testDb.$count(sourceScans)).toBe(0);
    expect(await testDb.$count(jobs)).toBe(0);
    const storedSource = await loadSource(fixture.source.id);
    expect(storedSource).toMatchObject({
      status: "healthy",
      consecutiveFailures: 0,
      leaseOwner: replacementRun.id,
    });
  });

  it("recovers a stable accepted summary after an ambiguous commit without degrading health", async () => {
    const fixture = await browserFixture("Ambiguous commit", {
      sourceStatus: "failing",
      consecutiveFailures: 3,
    });
    const operations: BrowserIngestionOperations = {
      ingestAccepted: async (db, input) => {
        await ingestBrowserScrapeOutcome(db, input);
        throw new Error("response was lost after commit");
      },
      recordFailure: recordBrowserScrapeFailure,
    };

    const summary = await processBrowserScrapeResult(testDb, outcomeInput(fixture), operations);

    expect(summary.discovered).toBe(1);
    expect(summary.newApplyNowJobIds).toHaveLength(1);
    expect(await testDb.$count(sourceScans)).toBe(1);
    expect(await testDb.$count(jobEvents)).toBe(1);
    const storedSource = await loadSource(fixture.source.id);
    expect(storedSource).toMatchObject({
      status: "healthy",
      consecutiveFailures: 0,
      leaseOwner: null,
    });
  });

  it("replays one terminal failure without a unique violation or a second health degradation", async () => {
    const fixture = await browserFixture("Failure replay");
    const original = new Error("generic ingestion failure");
    const failingOperations: BrowserIngestionOperations = {
      ingestAccepted: async () => {
        throw original;
      },
      recordFailure: recordBrowserScrapeFailure,
    };

    await expect(
      processBrowserScrapeResult(testDb, outcomeInput(fixture), failingOperations),
    ).rejects.toBe(original);
    await expect(processBrowserScrapeResult(testDb, outcomeInput(fixture))).rejects.toThrow();

    expect(await testDb.$count(sourceScans)).toBe(1);
    expect(await testDb.$count(jobs)).toBe(0);
    const storedSource = await loadSource(fixture.source.id);
    expect(storedSource).toMatchObject({
      status: "warning",
      consecutiveFailures: 1,
      leaseOwner: null,
    });
  });

  it("serializes concurrent duplicate ingestion and returns the same durable summary", async () => {
    const fixture = await browserFixture("Concurrent replay");
    const peer = createPeerDatabase();
    try {
      const [first, duplicate] = await Promise.all([
        processBrowserScrapeResult(testDb, outcomeInput(fixture)),
        processBrowserScrapeResult(peer, outcomeInput(fixture)),
      ]);

      expect(duplicate).toEqual(first);
      expect(await testDb.$count(sourceScans)).toBe(1);
      expect(await testDb.$count(jobs)).toBe(1);
      expect(await testDb.$count(jobEvents)).toBe(1);
    } finally {
      await peer.close();
    }
  });

  it("lets accepted outcome holding the scan lock commit before stale finalization captures its event", async () => {
    const fixture = await browserFixture("Atomic accepted race", {
      runStartedAt: new Date("2026-08-26T11:39:00.000Z"),
    });
    const finalizer = createPeerDatabase();
    const observer = createPeerDatabase();
    let finalization!: ReturnType<typeof finalizeStaleBrowserRun>;
    try {
      await testDb.transaction(async (tx) => {
        await ingestBrowserScrapeOutcomeInTransaction(tx, outcomeInput(fixture));
        finalization = finalizeStaleBrowserRun(finalizer, {
          scanRunId: fixture.run.id,
          now: staleNow,
        });
        await waitForBlockedScanQuery(observer);
      });

      await expect(finalization).resolves.toMatchObject({ finalized: true });
      const [storedJob] = await testDb.select({ id: jobs.id }).from(jobs);
      const [outbox] = await testDb.select().from(notificationOutbox);
      expect(outbox?.payload).toEqual({ scanRunId: fixture.run.id, jobIds: [storedJob?.id] });
      const storedSource = await loadSource(fixture.source.id);
      expect(storedSource).toMatchObject({ status: "healthy", leaseOwner: null });
    } finally {
      await finalizer.close();
      await observer.close();
    }
  });

  it("rejects accepted outcome without writes when stale finalization wins the scan lock", async () => {
    const fixture = await browserFixture("Atomic stale race", {
      runStartedAt: new Date("2026-08-26T11:39:00.000Z"),
    });
    const ingester = createPeerDatabase();
    const observer = createPeerDatabase();
    let lateIngestion!: Promise<unknown>;
    try {
      await testDb.transaction(async (tx) => {
        await finalizeStaleBrowserRunInTransaction(tx, {
          scanRunId: fixture.run.id,
          now: staleNow,
        });
        lateIngestion = ingestBrowserScrapeOutcome(ingester, outcomeInput(fixture));
        await waitForBlockedScanQuery(observer);
      });

      await expect(lateIngestion).rejects.toBeInstanceOf(BrowserIngestionConflictError);
      await expect(lateIngestion).rejects.toMatchObject({ code: "scan_already_finalized" });
      expect(await testDb.$count(sourceScans)).toBe(0);
      expect(await testDb.$count(jobs)).toBe(0);
      expect(await testDb.$count(jobEvents)).toBe(0);
      const storedSource = await loadSource(fixture.source.id);
      expect(storedSource).toMatchObject({
        status: "healthy",
        consecutiveFailures: 0,
        leaseOwner: null,
        leaseExpiresAt: null,
      });
    } finally {
      await ingester.close();
      await observer.close();
    }
  });

  it("lets a terminal failure holding the scan lock commit before stale finalization", async () => {
    const fixture = await browserFixture("Atomic failure race", {
      runStartedAt: new Date("2026-08-26T11:39:00.000Z"),
    });
    const finalizer = createPeerDatabase();
    const observer = createPeerDatabase();
    let finalization!: ReturnType<typeof finalizeStaleBrowserRun>;
    try {
      await testDb.transaction(async (tx) => {
        await recordBrowserScrapeFailureInTransaction(tx, outcomeInput(fixture));
        finalization = finalizeStaleBrowserRun(finalizer, {
          scanRunId: fixture.run.id,
          now: staleNow,
        });
        await waitForBlockedScanQuery(observer);
      });

      await expect(finalization).resolves.toMatchObject({
        finalized: true,
        outboxId: null,
        jobIds: [],
      });
      expect(await testDb.$count(sourceScans)).toBe(1);
      const storedSource = await loadSource(fixture.source.id);
      expect(storedSource).toMatchObject({
        status: "warning",
        consecutiveFailures: 1,
        leaseOwner: null,
      });
    } finally {
      await finalizer.close();
      await observer.close();
    }
  });

  it("rejects terminal failure without writes when stale finalization wins the scan lock", async () => {
    const fixture = await browserFixture("Atomic failure stale race", {
      runStartedAt: new Date("2026-08-26T11:39:00.000Z"),
    });
    const recorder = createPeerDatabase();
    const observer = createPeerDatabase();
    let lateFailure!: Promise<unknown>;
    try {
      await testDb.transaction(async (tx) => {
        await finalizeStaleBrowserRunInTransaction(tx, {
          scanRunId: fixture.run.id,
          now: staleNow,
        });
        lateFailure = recordBrowserScrapeFailure(recorder, outcomeInput(fixture));
        await waitForBlockedScanQuery(observer);
      });

      await expect(lateFailure).rejects.toMatchObject({ code: "scan_already_finalized" });
      expect(await testDb.$count(sourceScans)).toBe(0);
      const storedSource = await loadSource(fixture.source.id);
      expect(storedSource).toMatchObject({
        status: "healthy",
        consecutiveFailures: 0,
        leaseOwner: null,
        leaseExpiresAt: null,
      });
    } finally {
      await recorder.close();
      await observer.close();
    }
  });
});
