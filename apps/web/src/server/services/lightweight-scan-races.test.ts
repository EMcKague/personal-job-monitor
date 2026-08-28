import type { ScrapedJob, ValidatedUrl } from "@job-monitor/core";
import {
  completeScanRun,
  createCompany,
  createDatabase,
  createScanRun,
  createSource,
  findSourceWithCompanyById,
  finalizeStaleScanRun,
  finalizeStaleScanRunInTransaction,
  jobEvents,
  jobs,
  jobVersions,
  leaseSources,
  ingestLightweightScrapeResultWithSourceScan,
  ingestLightweightScrapeResultWithSourceScanAndHealth,
  ingestLightweightScrapeResultWithSourceScanInTransaction,
  LightweightScanConflictError,
  markLightweightSourceAttempted,
  markLightweightSourceAttemptedInTransaction,
  notificationOutbox,
  recordLightweightSourceScan,
  scanRuns,
  sourceScans,
  updateSource,
  updateLightweightSourceHealth,
  updateLightweightSourceHealthInTransaction,
  type Database,
  type LightweightIngestInput,
  type SourceWithCompany,
} from "@job-monitor/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applyMigrations, testDb, truncateAll } from "../../../../../scripts/test-database";
import { createAdapterRegistry } from "../adapter-registry";
import { createDatabaseScanPorts, createDatabaseStaleRunPorts } from "./database-scan-ports";
import { finalizeStaleRuns } from "./finalize-stale-runs";
import { runLightweightScan, type ScanPorts } from "./run-lightweight-scan";
import {
  applySourceOverride,
  pauseSourceById,
  updateSourceFromUrlWithDependencies,
} from "./source-management";

beforeAll(applyMigrations);
beforeEach(truncateAll);
afterAll(() => testDb.close());

type Fixture = {
  source: SourceWithCompany;
  scanRunId: string;
  attemptedAt: Date;
  observedAt: Date;
  input: LightweightIngestInput;
};

function scrapedJob(): ScrapedJob {
  return {
    sourceJobId: "software-123",
    canonicalUrl: "https://example.com/jobs/software-123",
    title: "Senior Software Engineer",
    locations: [],
    remoteStatus: "unknown",
    compensation: null,
    compensationText: null,
    descriptionHtml: "<p>Build software.</p>",
    descriptionText: "Build software.",
    sourcePostedAt: null,
    sourceUpdatedAt: null,
    sourceValidThrough: null,
  };
}

function validated(value: string): ValidatedUrl {
  const url = new URL(value);
  return { url, hostname: url.hostname, addresses: ["8.8.8.8"] };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((ready) => {
    resolve = ready;
  });
  return { promise, resolve };
}

async function createFixture(label: string): Promise<Fixture> {
  const observedAt = new Date();
  const attemptedAt = new Date(observedAt.getTime() - 2_000);
  const startedAt = new Date(observedAt.getTime() - 5_000);
  const finishedAt = new Date(observedAt.getTime() - 1_000);
  const company = await createCompany(testDb, { name: label, kind: "standard" });
  const created = await createSource(testDb, {
    companyId: company.id,
    name: `${label} careers`,
    url: `https://example.com/${label.toLowerCase().replaceAll(" ", "-")}`,
    adapterType: "greenhouse",
    adapterConfig: { boardToken: "original" },
    runtime: "vercel",
  });
  const { run } = await createScanRun(testDb, {
    idempotencyKey: `lightweight-fence:${label}`,
    runtime: "vercel",
    trigger: "manual",
    slot: "manual",
    startedAt,
    expectedSources: 1,
  });
  await leaseSources(testDb, {
    runtime: "vercel",
    scanRunId: run.id,
    requestedSourceId: created.id,
    limit: 1,
    now: new Date(observedAt.getTime() - 1_000),
    leaseMs: 120_000,
  });
  const source = await findSourceWithCompanyById(testDb, created.id);
  if (!source) throw new Error("fixture source missing");
  return {
    source,
    scanRunId: run.id,
    attemptedAt,
    observedAt,
    input: {
      fence: { scanRunId: run.id, sourceId: source.id },
      source,
      observedAt,
      result: {
        sourceId: source.id,
        adapterVersion: "greenhouse-v1",
        startedAt: startedAt.toISOString(),
        finishedAt: finishedAt.toISOString(),
        complete: true,
        emptyResultConfirmed: false,
        jobs: [scrapedJob()],
        diagnostics: [],
      },
      sourceScan: {
        adapterType: source.adapterType,
        startedAt,
        finishedAt,
        durationMs: finishedAt.getTime() - startedAt.getTime(),
        observedCount: 1,
        complete: true,
        status: "healthy",
        diagnostics: [],
      },
    },
  };
}

function createPeerDatabase(): Database {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is required");
  return createDatabase(url);
}

async function waitForBlockedSourceQuery(observer: Database): Promise<void> {
  await waitForBlockedQuery(observer, "sources");
}

async function waitForBlockedQuery(observer: Database, relation: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const [row] = await observer.$client<{ blocked: number }[]>`
      select count(*)::int as blocked
      from pg_stat_activity
      where datname = current_database()
        and pid <> pg_backend_pid()
        and wait_event_type = 'Lock'
        and query ilike ${`%${relation}%`}
    `;
    if ((row?.blocked ?? 0) > 0) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${relation} lock contention`);
}

async function editCompanyKind(
  db: Database,
  source: SourceWithCompany,
  companyKind: "standard" | "goal",
) {
  return updateSourceFromUrlWithDependencies(
    {
      sourceId: source.id,
      companyName: source.company.name,
      companyKind,
      sourceName: source.name,
      url: `${source.url}/`,
    },
    {
      db,
      validateUrl: async (url) => validated(url),
      detect: async () => {
        throw new Error("canonical-equivalent metadata edit must not redetect");
      },
    },
  );
}

async function createProductionSource(
  label: string,
  companyId?: string,
): Promise<SourceWithCompany> {
  const resolvedCompanyId =
    companyId ??
    (
      await createCompany(testDb, {
        name: label,
        kind: "standard",
      })
    ).id;
  const source = await createSource(testDb, {
    companyId: resolvedCompanyId,
    name: `${label} careers`,
    url: `https://example.com/${label.toLowerCase().replaceAll(" ", "-")}`,
    adapterType: "greenhouse",
    adapterConfig: { boardToken: label.toLowerCase().replaceAll(" ", "-") },
    runtime: "vercel",
  });
  const loaded = await findSourceWithCompanyById(testDb, source.id);
  if (!loaded) throw new Error("production source fixture missing");
  return loaded;
}

function productionAdapters(
  observedAt: Date,
  beforeResult: () => Promise<void> = async () => undefined,
) {
  return createAdapterRegistry([
    {
      adapterType: "greenhouse",
      version: "greenhouse-v1",
      detect: async () => null,
      scrape: async (leased) => {
        await beforeResult();
        return {
          sourceId: leased.id,
          adapterVersion: "greenhouse-v1",
          startedAt: new Date(observedAt.getTime() - 1_000).toISOString(),
          finishedAt: observedAt.toISOString(),
          complete: true,
          emptyResultConfirmed: false,
          jobs: [scrapedJob()],
          diagnostics: [],
        };
      },
    },
  ]);
}

function startProductionScan(
  db: Database,
  sourceId: string,
  observedAt: Date,
  adapters = productionAdapters(observedAt),
) {
  return runLightweightScan({
    trigger: "manual",
    slot: "manual",
    requestedSourceId: sourceId,
    now: observedAt,
    deadlineMs: 240_000,
    concurrency: 1,
    ports: createDatabaseScanPorts(db, {
      adapters,
      now: () => observedAt,
      randomId: () => `production-race-${sourceId}`,
    }),
  });
}

async function startScheduledProductionScan(
  db: Database,
  sourceId: string,
  observedAt: Date,
  adapters = productionAdapters(observedAt),
) {
  await finalizeStaleRuns({ now: observedAt, ports: createDatabaseStaleRunPorts(db) });
  return runLightweightScan({
    trigger: "schedule",
    slot: "morning-scan",
    now: observedAt,
    deadlineMs: 240_000,
    concurrency: 1,
    ports: createDatabaseScanPorts(db, {
      adapters,
      now: () => observedAt,
    }),
  });
}

function fallbackInput(fixture: Fixture) {
  return {
    fence: fixture.input.fence,
    sourceScan: {
      ...fixture.input.sourceScan,
      complete: false,
      status: "warning" as const,
      diagnostics: [
        { category: "unexpected_error", message: "Ingestion failed", retryable: false },
      ],
    },
  };
}

async function expectFenceRejectedEverywhere(fixture: Fixture): Promise<void> {
  const conflict = (promise: Promise<unknown>) =>
    expect(promise).rejects.toBeInstanceOf(LightweightScanConflictError);
  await conflict(
    markLightweightSourceAttempted(testDb, {
      fence: fixture.input.fence,
      attemptedAt: fixture.attemptedAt,
    }),
  );
  await conflict(ingestLightweightScrapeResultWithSourceScan(testDb, fixture.input));
  await conflict(
    ingestLightweightScrapeResultWithSourceScanAndHealth(testDb, {
      ...fixture.input,
      health: {
        status: "healthy",
        consecutiveFailures: 0,
        consecutiveBudgetFailures: 0,
      },
      lastSucceededAt: fixture.observedAt,
      lastJobCount: 1,
    }),
  );
  await conflict(recordLightweightSourceScan(testDb, fallbackInput(fixture)));
  await conflict(
    updateLightweightSourceHealth(testDb, {
      fence: fixture.input.fence,
      health: {
        status: "healthy",
        consecutiveFailures: 0,
        consecutiveBudgetFailures: 0,
      },
      lastSucceededAt: fixture.observedAt,
      lastJobCount: 1,
    }),
  );
}

async function expectNoOutcomeWrites(fixture: Fixture): Promise<void> {
  expect(await testDb.$count(sourceScans)).toBe(0);
  expect(await testDb.$count(jobs)).toBe(0);
  expect(await testDb.$count(jobVersions)).toBe(0);
  expect(await testDb.$count(jobEvents)).toBe(0);
  const source = await findSourceWithCompanyById(testDb, fixture.source.id);
  expect(source).toMatchObject({
    lastAttemptedAt: null,
    lastSucceededAt: null,
    lastJobCount: null,
    lastMatchAt: null,
  });
}

describe("lightweight durable-write fence", () => {
  it("rejects every durable outcome write after natural lease expiry", async () => {
    const fixture = await createFixture("Expired lease");
    await updateSource(testDb, fixture.source.id, {
      leaseExpiresAt: new Date(Date.now() - 1),
    });

    await expectFenceRejectedEverywhere(fixture);
    await expectNoOutcomeWrites(fixture);
  });

  it("rejects every durable outcome write after the scan run becomes terminal", async () => {
    const fixture = await createFixture("Terminal run");
    await completeScanRun(testDb, {
      id: fixture.scanRunId,
      status: "failed",
      finishedAt: new Date(),
      summary: { sourcesSucceeded: 0, sourcesFailed: 1 },
    });

    await expectFenceRejectedEverywhere(fixture);
    await expectNoOutcomeWrites(fixture);
  });

  it("allows a terminal failure scan after a real ingestion rollback while the lease stays live", async () => {
    const fixture = await createFixture("Live fallback");
    const invalid = {
      ...fixture.input,
      result: {
        ...fixture.input.result,
        jobs: [
          {
            ...scrapedJob(),
            compensation: {
              minimum: 100_000_000_000_000,
              maximum: null,
              currency: "USD",
              interval: "year" as const,
            },
          },
        ],
      },
    };

    await expect(
      ingestLightweightScrapeResultWithSourceScanAndHealth(testDb, {
        ...invalid,
        health: {
          status: "healthy",
          consecutiveFailures: 0,
          consecutiveBudgetFailures: 0,
        },
        lastSucceededAt: fixture.observedAt,
        lastJobCount: 1,
      }),
    ).rejects.toThrow();
    await recordLightweightSourceScan(testDb, fallbackInput(fixture));
    await updateLightweightSourceHealth(testDb, {
      fence: fixture.input.fence,
      health: {
        status: "warning",
        consecutiveFailures: 1,
        consecutiveBudgetFailures: 0,
      },
    });

    expect(await testDb.select().from(sourceScans)).toEqual([
      expect.objectContaining({ complete: false, status: "warning", observedCount: 1 }),
    ]);
    expect(await testDb.$count(jobs)).toBe(0);
    expect(await testDb.$count(jobEvents)).toBe(0);
    const source = await findSourceWithCompanyById(testDb, fixture.source.id);
    expect(source).toMatchObject({
      status: "warning",
      consecutiveFailures: 1,
      lastSucceededAt: null,
      lastJobCount: null,
      leaseOwner: fixture.scanRunId,
    });
  });
});

describe("production lightweight orchestration races", () => {
  it("commits the immediate outbox with the terminal run before a post-scan abort", async () => {
    const target = await createProductionSource("Atomic terminal outbox");
    const observedAt = new Date();
    const lifecycle = new AbortController();
    const scanDb = createPeerDatabase();
    const observer = createPeerDatabase();
    try {
      const summary = await runLightweightScan({
        trigger: "manual",
        slot: "manual",
        requestedSourceId: target.id,
        signal: lifecycle.signal,
        now: observedAt,
        deadlineMs: 240_000,
        concurrency: 1,
        ports: createDatabaseScanPorts(scanDb, {
          adapters: productionAdapters(observedAt),
          now: () => observedAt,
          randomId: () => "atomic-terminal-outbox",
          lifecycleSignal: lifecycle.signal,
        }),
      });

      lifecycle.abort(new Error("post-terminal notification tail expired"));
      await scanDb.$client.end({ timeout: 0 });

      const [event] = await observer.select().from(jobEvents);
      if (!event) throw new Error("atomic terminal event missing");
      expect(summary.newApplyNowJobIds).toEqual([event.jobId]);
      expect(await observer.select().from(scanRuns)).toEqual([
        expect.objectContaining({
          id: summary.scanRunId,
          status: "complete",
          finishedAt: observedAt,
        }),
      ]);
      expect(await observer.select().from(notificationOutbox)).toEqual([
        expect.objectContaining({
          payload: { scanRunId: summary.scanRunId, jobIds: [event.jobId] },
          status: "pending",
          nextAttemptAt: observedAt,
        }),
      ]);
      expect(await findSourceWithCompanyById(observer, target.id)).toMatchObject({
        leaseOwner: null,
        leaseExpiresAt: null,
      });
    } finally {
      await scanDb.$client.end({ timeout: 0 });
      await observer.close();
    }
  });

  it("rolls back terminalization when cancellation interrupts atomic outbox staging", async () => {
    const target = await createProductionSource("Cancelled atomic terminal outbox");
    const observedAt = new Date();
    const lifecycle = new AbortController();
    const scanDb = createPeerDatabase();
    const blocker = createPeerDatabase();
    const observer = createPeerDatabase();
    const ports = createDatabaseScanPorts(scanDb, {
      adapters: productionAdapters(observedAt),
      now: () => observedAt,
      randomId: () => "cancelled-atomic-terminal-outbox",
      lifecycleSignal: lifecycle.signal,
    });
    let scanOutcome!: Promise<{ error: unknown }>;
    try {
      await blocker.$client.begin(async (transaction) => {
        await transaction.unsafe('lock table "notification_outbox" in access exclusive mode');
        const scan = runLightweightScan({
          trigger: "manual",
          slot: "manual",
          requestedSourceId: target.id,
          signal: lifecycle.signal,
          now: observedAt,
          deadlineMs: 240_000,
          concurrency: 1,
          ports,
        });
        scanOutcome = scan.then(
          () => ({ error: new Error("scan unexpectedly completed") }),
          (error: unknown) => ({ error }),
        );
        await waitForBlockedQuery(observer, "notification_outbox");

        lifecycle.abort(new Error("terminal outbox lifecycle expired"));
      });
      await scanDb.$client.end({ timeout: 0 });
      const { error } = await scanOutcome;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).not.toBe("scan unexpectedly completed");

      const [event] = await observer.select().from(jobEvents);
      const [running] = await observer.select().from(scanRuns);
      if (!event || !running) throw new Error("cancelled terminal fixture missing");
      expect(running).toMatchObject({ status: "running", finishedAt: null });
      expect(await observer.$count(notificationOutbox)).toBe(0);

      const recoveredAt = new Date(observedAt.getTime() + 5 * 60_000);
      await expect(
        finalizeStaleScanRun(observer, { scanRunId: running.id, now: recoveredAt }),
      ).resolves.toMatchObject({ finalized: true, jobIds: [event.jobId] });
      await expect(
        finalizeStaleScanRun(observer, { scanRunId: running.id, now: recoveredAt }),
      ).resolves.toMatchObject({ finalized: false });
      expect(await observer.select().from(notificationOutbox)).toEqual([
        expect.objectContaining({
          payload: { scanRunId: running.id, jobIds: [event.jobId] },
          status: "pending",
        }),
      ]);
    } finally {
      lifecycle.abort(new Error("terminal outbox test cleanup"));
      await scanOutcome?.catch(() => undefined);
      await scanDb.$client.end({ timeout: 0 });
      await blocker.close();
      await observer.close();
    }
  });

  it("rolls back a blocked ingest when the enclosing lifecycle expires", async () => {
    const target = await createProductionSource("Cancelled blocked ingest");
    const observedAt = new Date();
    const lifecycle = new AbortController();
    const scrapeStarted = deferred();
    const allowResult = deferred();
    const scanDb = createPeerDatabase();
    const blocker = createPeerDatabase();
    const observer = createPeerDatabase();
    const adapters = productionAdapters(observedAt, async () => {
      scrapeStarted.resolve();
      await allowResult.promise;
    });
    const [{ pid: scanBackendPid }] = await scanDb.$client<{ pid: number }[]>`
      select pg_backend_pid()::int as pid
    `;
    if (scanBackendPid === undefined) throw new Error("scan backend PID missing");
    const ports = createDatabaseScanPorts(scanDb, {
      adapters,
      now: () => observedAt,
      randomId: () => "cancelled-blocked-ingest",
      lifecycleSignal: lifecycle.signal,
    } as Parameters<typeof createDatabaseScanPorts>[1] & {
      lifecycleSignal: AbortSignal;
    });
    const scan = runLightweightScan({
      trigger: "manual",
      slot: "manual",
      requestedSourceId: target.id,
      signal: lifecycle.signal,
      now: observedAt,
      deadlineMs: 240_000,
      concurrency: 1,
      ports,
    });
    const lifecycleExpired = new Error("test lightweight lifecycle expired");
    const bounded = Promise.race([
      scan,
      new Promise<never>((_resolve, reject) => {
        lifecycle.signal.addEventListener("abort", () => reject(lifecycleExpired), {
          once: true,
        });
      }),
    ]);

    try {
      await scrapeStarted.promise;
      const [run] = await testDb.select().from(scanRuns);
      if (!run) throw new Error("running lightweight scan missing");
      await blocker.$client.begin(async (transaction) => {
        await transaction.unsafe('select id from "scan_runs" where id = $1 for update', [run.id]);
        allowResult.resolve();
        await waitForBlockedQuery(observer, "scan_runs");

        lifecycle.abort(lifecycleExpired);
        await expect(bounded).rejects.toBe(lifecycleExpired);
      });
      await scan.catch(() => undefined);

      expect(await testDb.$count(sourceScans)).toBe(0);
      expect(await testDb.$count(jobs)).toBe(0);
      expect(await testDb.$count(jobVersions)).toBe(0);
      expect(await testDb.$count(jobEvents)).toBe(0);
      expect(await testDb.$count(notificationOutbox)).toBe(0);
      expect(await findSourceWithCompanyById(testDb, target.id)).toMatchObject({
        status: "healthy",
        consecutiveFailures: 0,
        consecutiveBudgetFailures: 0,
        lastSucceededAt: null,
        lastJobCount: null,
        leaseOwner: run.id,
      });
      const [connection] = await observer.$client<{ count: number }[]>`
        select count(*)::int as count
        from pg_stat_activity
        where pid = ${scanBackendPid}
      `;
      expect(connection?.count).toBe(0);
    } finally {
      allowResult.resolve();
      await scanDb.$client.end({ timeout: 0 });
      await blocker.close();
      await observer.close();
    }
  });

  it("lets lightweight ingestion holding the run lock commit before stale recovery", async () => {
    const fixture = await createFixture("Lightweight ingest wins stale race");
    const finalizer = createPeerDatabase();
    const observer = createPeerDatabase();
    let finalization!: ReturnType<typeof finalizeStaleScanRun>;
    try {
      await testDb.transaction(async (tx) => {
        await ingestLightweightScrapeResultWithSourceScanInTransaction(tx, fixture.input);
        finalization = finalizeStaleScanRun(finalizer, {
          scanRunId: fixture.scanRunId,
          now: new Date(fixture.observedAt.getTime() + 5 * 60_000),
        });
        await waitForBlockedQuery(observer, "scan_runs");
      });

      await expect(finalization).resolves.toMatchObject({ finalized: true });
      const [event] = await testDb.select().from(jobEvents);
      if (!event) throw new Error("ingest-first lightweight event missing");
      expect(await testDb.select().from(notificationOutbox)).toEqual([
        expect.objectContaining({
          payload: { scanRunId: fixture.scanRunId, jobIds: [event.jobId] },
          status: "pending",
        }),
      ]);
      expect(await testDb.select().from(scanRuns)).toEqual([
        expect.objectContaining({
          id: fixture.scanRunId,
          status: "partial",
          completedSources: 1,
        }),
      ]);
    } finally {
      await finalizer.close();
      await observer.close();
    }
  });

  it("rejects lightweight ingestion when stale recovery holds and wins the run lock", async () => {
    const fixture = await createFixture("Lightweight finalizer wins stale race");
    const ingester = createPeerDatabase();
    const observer = createPeerDatabase();
    let lateIngestion!: Promise<unknown>;
    try {
      await testDb.transaction(async (tx) => {
        await expect(
          finalizeStaleScanRunInTransaction(tx, {
            scanRunId: fixture.scanRunId,
            now: new Date(fixture.observedAt.getTime() + 5 * 60_000),
          }),
        ).resolves.toMatchObject({ finalized: true });
        lateIngestion = ingester.transaction((peerTx) =>
          ingestLightweightScrapeResultWithSourceScanInTransaction(peerTx, fixture.input),
        );
        await waitForBlockedQuery(observer, "scan_runs");
      });

      await expect(lateIngestion).rejects.toBeInstanceOf(LightweightScanConflictError);
      await expect(lateIngestion).rejects.toMatchObject({ code: "scan_already_finalized" });
      expect(await testDb.$count(sourceScans)).toBe(0);
      expect(await testDb.$count(jobs)).toBe(0);
      expect(await testDb.$count(jobVersions)).toBe(0);
      expect(await testDb.$count(jobEvents)).toBe(0);
      expect(await testDb.$count(notificationOutbox)).toBe(0);
      expect(await testDb.select().from(scanRuns)).toEqual([
        expect.objectContaining({ id: fixture.scanRunId, status: "partial" }),
      ]);
      expect(await findSourceWithCompanyById(testDb, fixture.source.id)).toMatchObject({
        leaseOwner: null,
        leaseExpiresAt: null,
      });
    } finally {
      await ingester.close();
      await observer.close();
    }
  });

  it("returns one durable successful result when stale finalization queues behind ingestion", async () => {
    const target = await createProductionSource("Durable ingest-first finalization");
    const startedAt = new Date();
    const staleAt = new Date(startedAt.getTime() + 240_000);
    const blocker = createPeerDatabase();
    const ingester = createPeerDatabase();
    const duplicate = createPeerDatabase();
    const observer = createPeerDatabase();
    let originalRun!: ReturnType<typeof startScheduledProductionScan>;
    let duplicateRun!: ReturnType<typeof startScheduledProductionScan>;

    try {
      await blocker.$client.begin(async (transaction) => {
        await transaction.unsafe('lock table "job_events" in access exclusive mode');
        originalRun = startScheduledProductionScan(ingester, target.id, startedAt);
        await waitForBlockedQuery(observer, "job_events");

        duplicateRun = startScheduledProductionScan(duplicate, target.id, staleAt);
        await waitForBlockedQuery(observer, "scan_runs");
      });

      const [original, staleDuplicate] = await Promise.all([originalRun, duplicateRun]);
      const [run] = await testDb.select().from(scanRuns);
      const [event] = await testDb.select().from(jobEvents);
      if (!event) throw new Error("durable event missing");

      expect(original).toEqual({
        scanRunId: run?.id,
        skipped: false,
        sourcesSucceeded: 1,
        sourcesFailed: 0,
        newApplyNowJobIds: [event.jobId],
        newGoalJobIds: [],
      });
      expect(staleDuplicate).toMatchObject({ scanRunId: original.scanRunId, skipped: true });
      expect(run).toMatchObject({
        status: "partial",
        expectedSources: 1,
        completedSources: 1,
        summary: {
          sourcesSucceeded: 1,
          sourcesFailed: 0,
          newApplyNowJobIds: [event.jobId],
          newGoalJobIds: [],
        },
      });
      expect(await testDb.select().from(sourceScans)).toEqual([
        expect.objectContaining({ scanRunId: run?.id, sourceId: target.id, complete: true }),
      ]);
      expect(await testDb.$count(jobs)).toBe(1);
      expect(await testDb.$count(jobVersions)).toBe(1);
      expect(await testDb.$count(jobEvents)).toBe(1);
      expect(await findSourceWithCompanyById(testDb, target.id)).toMatchObject({
        status: "healthy",
        lastSucceededAt: startedAt,
        lastJobCount: 1,
        leaseOwner: null,
        leaseExpiresAt: null,
      });
    } finally {
      await blocker.close();
      await ingester.close();
      await duplicate.close();
      await observer.close();
    }
  });

  it("returns one durable failure when stale finalization locks the run before ingestion", async () => {
    const target = await createProductionSource("Durable terminal-first finalization");
    const startedAt = new Date();
    const staleAt = new Date(startedAt.getTime() + 300_000);
    const scrapeStarted = deferred();
    const allowResult = deferred();
    const blocker = createPeerDatabase();
    const ingester = createPeerDatabase();
    const duplicate = createPeerDatabase();
    const observer = createPeerDatabase();
    const adapters = productionAdapters(startedAt, async () => {
      scrapeStarted.resolve();
      await allowResult.promise;
    });
    let duplicateRun!: ReturnType<typeof startScheduledProductionScan>;

    try {
      const originalRun = startScheduledProductionScan(ingester, target.id, startedAt, adapters);
      await scrapeStarted.promise;

      await blocker.$client.begin(async (transaction) => {
        await transaction.unsafe('lock table "source_scans" in access exclusive mode');
        duplicateRun = startScheduledProductionScan(duplicate, target.id, staleAt);
        await waitForBlockedQuery(observer, "source_scans");

        allowResult.resolve();
        await waitForBlockedQuery(observer, "scan_runs");
      });

      const [original, staleDuplicate] = await Promise.all([originalRun, duplicateRun]);
      const [run] = await testDb.select().from(scanRuns);

      expect(original).toEqual({
        scanRunId: run?.id,
        skipped: false,
        sourcesSucceeded: 0,
        sourcesFailed: 1,
        newApplyNowJobIds: [],
        newGoalJobIds: [],
      });
      expect(staleDuplicate).toEqual({ ...original, skipped: true });
      expect(run).toMatchObject({
        status: "partial",
        expectedSources: 1,
        completedSources: 0,
        summary: {
          sourcesSucceeded: 0,
          sourcesFailed: 1,
          newApplyNowJobIds: [],
          newGoalJobIds: [],
        },
      });
      expect(await testDb.$count(sourceScans)).toBe(0);
      expect(await testDb.$count(jobs)).toBe(0);
      expect(await testDb.$count(jobVersions)).toBe(0);
      expect(await testDb.$count(jobEvents)).toBe(0);
      expect(await findSourceWithCompanyById(testDb, target.id)).toMatchObject({
        status: "healthy",
        lastAttemptedAt: startedAt,
        lastSucceededAt: null,
        lastJobCount: null,
        leaseOwner: null,
        leaseExpiresAt: null,
      });
    } finally {
      allowResult.resolve();
      await blocker.close();
      await ingester.close();
      await duplicate.close();
      await observer.close();
    }
  });

  it("keeps a complete durable ingest successful when pause commits before cleanup", async () => {
    const company = await createCompany(testDb, {
      name: "Production outcome race",
      kind: "standard",
    });
    const source = await createSource(testDb, {
      companyId: company.id,
      name: "Production outcome careers",
      url: "https://example.com/production-outcome",
      adapterType: "greenhouse",
      adapterConfig: { boardToken: "production-outcome" },
      runtime: "vercel",
    });
    const scanDb = createPeerDatabase();
    const mutator = createPeerDatabase();
    const ingestCommitted = deferred();
    const allowCleanup = deferred();
    const observedAt = new Date();
    const adapters = createAdapterRegistry([
      {
        adapterType: "greenhouse",
        version: "greenhouse-v1",
        detect: async () => null,
        scrape: async (leased) => ({
          sourceId: leased.id,
          adapterVersion: "greenhouse-v1",
          startedAt: new Date(observedAt.getTime() - 1_000).toISOString(),
          finishedAt: observedAt.toISOString(),
          complete: true,
          emptyResultConfirmed: false,
          jobs: [scrapedJob()],
          diagnostics: [],
        }),
      },
    ]);
    const productionPorts = createDatabaseScanPorts(scanDb, {
      adapters,
      now: () => observedAt,
      randomId: () => "production-outcome-race",
    });
    const ports: ScanPorts = {
      ...productionPorts,
      async ingestResult(input) {
        const summary = await productionPorts.ingestResult(input);
        ingestCommitted.resolve();
        await allowCleanup.promise;
        return summary;
      },
    };

    try {
      const running = runLightweightScan({
        trigger: "manual",
        slot: "manual",
        requestedSourceId: source.id,
        now: observedAt,
        deadlineMs: 240_000,
        concurrency: 1,
        ports,
      });
      await ingestCommitted.promise;
      await pauseSourceById(mutator, source.id);
      allowCleanup.resolve();

      const summary = await running;
      expect(summary).toMatchObject({
        skipped: false,
        sourcesSucceeded: 1,
        sourcesFailed: 0,
      });
      expect(summary.newApplyNowJobIds).toHaveLength(1);
      expect(summary.newGoalJobIds).toEqual([]);

      const [run] = await testDb.select().from(scanRuns);
      expect(run).toMatchObject({
        id: summary.scanRunId,
        status: "complete",
        completedSources: 1,
        summary: expect.objectContaining({
          sourcesSucceeded: 1,
          sourcesFailed: 0,
        }),
      });
      expect(await testDb.select().from(sourceScans)).toEqual([
        expect.objectContaining({ scanRunId: summary.scanRunId, complete: true }),
      ]);
      expect(await testDb.$count(jobs)).toBe(1);
      expect(await testDb.$count(jobVersions)).toBe(1);
      expect(await testDb.$count(jobEvents)).toBe(1);
      expect(await findSourceWithCompanyById(testDb, source.id)).toMatchObject({
        active: false,
        status: "paused",
        leaseOwner: null,
        leaseExpiresAt: null,
        lastSucceededAt: observedAt,
        lastJobCount: 1,
        lastMatchAt: observedAt,
      });
    } finally {
      allowCleanup.resolve();
      await scanDb.close();
      await mutator.close();
    }
  });

  it.each([
    { label: "the leased source", editSibling: false },
    { label: "a sibling source", editSibling: true },
  ])(
    "uses the current goal-company kind when $label metadata edit commits before ingestion",
    async ({ editSibling }) => {
      const target = await createProductionSource(
        editSibling ? "Sibling target" : "Same-source target",
      );
      const edited = editSibling
        ? await createProductionSource("Sibling editor", target.companyId)
        : target;
      const scanDb = createPeerDatabase();
      const mutator = createPeerDatabase();
      const scrapeStarted = deferred();
      const allowResult = deferred();
      const observedAt = new Date();
      const adapters = productionAdapters(observedAt, async () => {
        scrapeStarted.resolve();
        await allowResult.promise;
      });

      try {
        const running = startProductionScan(scanDb, target.id, observedAt, adapters);
        await scrapeStarted.promise;
        await editCompanyKind(mutator, edited, "goal");
        expect(await findSourceWithCompanyById(testDb, target.id)).toMatchObject({
          company: { kind: "goal" },
          leaseOwner: expect.any(String),
        });
        allowResult.resolve();

        const summary = await running;
        expect(summary.newApplyNowJobIds).toEqual([]);
        expect(summary.newGoalJobIds).toHaveLength(1);
        expect(await testDb.select().from(jobs)).toEqual([
          expect.objectContaining({ matchCategory: "goal" }),
        ]);
        expect(await testDb.select().from(jobEvents)).toEqual([
          expect.objectContaining({ eventType: "discovered", matchCategory: "goal" }),
        ]);
      } finally {
        allowResult.resolve();
        await scanDb.close();
        await mutator.close();
      }
    },
  );

  it("locks the current company behind ingestion before a sibling edit can change its kind", async () => {
    const target = await createProductionSource("Ingestion-first target");
    const sibling = await createProductionSource("Ingestion-first sibling", target.companyId);
    const blocker = createPeerDatabase();
    const scanDb = createPeerDatabase();
    const mutator = createPeerDatabase();
    const observer = createPeerDatabase();
    const observedAt = new Date();
    let running!: ReturnType<typeof startProductionScan>;
    let editing!: ReturnType<typeof editCompanyKind>;
    let blockedObservation!: Promise<"blocked" | "not-blocked">;
    let editState: "blocked" | "settled" | undefined;

    try {
      await blocker.$client.begin(async (transaction) => {
        await transaction.unsafe('lock table "job_events" in access exclusive mode');
        running = startProductionScan(scanDb, target.id, observedAt);
        await waitForBlockedQuery(observer, "job_events");

        editing = editCompanyKind(mutator, sibling, "goal");
        blockedObservation = waitForBlockedQuery(observer, "companies").then(
          () => "blocked",
          () => "not-blocked",
        );
        editState = await Promise.race([
          editing.then(() => "settled" as const),
          blockedObservation,
        ]);
      });

      const [summary] = await Promise.all([running, editing]);
      await blockedObservation;
      expect(editState).toBe("blocked");
      expect(summary.newApplyNowJobIds).toHaveLength(1);
      expect(summary.newGoalJobIds).toEqual([]);
      expect(await testDb.select().from(jobs)).toEqual([
        expect.objectContaining({ matchCategory: "apply_now" }),
      ]);
      expect(await testDb.select().from(jobEvents)).toEqual([
        expect.objectContaining({ eventType: "discovered", matchCategory: "apply_now" }),
      ]);
      expect(await findSourceWithCompanyById(testDb, target.id)).toMatchObject({
        company: { kind: "goal" },
      });
    } finally {
      await blocker.close();
      await scanDb.close();
      await mutator.close();
      await observer.close();
    }
  });
});

const mutations = [
  {
    label: "pause",
    apply: (db: Database, sourceId: string) => pauseSourceById(db, sourceId),
    expected: {
      active: false,
      status: "paused",
      adapterType: "greenhouse",
      adapterConfig: { boardToken: "original" },
    },
    expectedUrl: (source: SourceWithCompany) => source.url,
  },
  {
    label: "classification override",
    apply: (db: Database, sourceId: string) =>
      applySourceOverride(db, {
        sourceId,
        adapterType: "static-html",
        runtime: "vercel",
        adapterConfig: {
          itemSelector: ".new-job",
          titleSelector: ".new-title",
          urlSelector: "a.new-apply",
        },
      }),
    expected: {
      active: true,
      status: "healthy",
      adapterType: "static-html",
      adapterConfig: {
        itemSelector: ".new-job",
        titleSelector: ".new-title",
        urlSelector: "a.new-apply",
      },
    },
    expectedUrl: (source: SourceWithCompany) => source.url,
  },
  {
    label: "URL and classification edit",
    apply: (db: Database, sourceId: string) =>
      updateSourceFromUrlWithDependencies(
        {
          sourceId,
          companyName: "URL-edited company",
          companyKind: "goal",
          sourceName: "URL-edited careers",
          url: "https://jobs.lever.co/race-updated",
        },
        {
          db,
          validateUrl: async (url) => validated(url),
          detect: async () => ({
            adapterType: "lever",
            runtime: "vercel",
            confidence: "high",
            adapterConfig: { site: "race-updated" },
            diagnostics: [],
          }),
        },
      ),
    expected: {
      active: true,
      status: "healthy",
      adapterType: "lever",
      adapterConfig: { site: "race-updated" },
    },
    expectedUrl: () => "https://jobs.lever.co/race-updated",
  },
] as const;

describe.each(mutations)("lightweight race: $label", ({ label, apply, expected, expectedUrl }) => {
  it("persists no stale outcome when the mutation holds the source lock and wins", async () => {
    const fixture = await createFixture(`${label} wins`);
    const ingester = createPeerDatabase();
    const observer = createPeerDatabase();
    let lateIngestion!: Promise<unknown>;
    try {
      await testDb.transaction(async (transaction) => {
        const db = transaction as unknown as Database;
        await apply(db, fixture.source.id);
        lateIngestion = ingestLightweightScrapeResultWithSourceScan(ingester, fixture.input);
        await waitForBlockedSourceQuery(observer);
      });

      await expect(lateIngestion).rejects.toBeInstanceOf(LightweightScanConflictError);
      await expectFenceRejectedEverywhere(fixture);
      await expectNoOutcomeWrites(fixture);
      const source = await findSourceWithCompanyById(testDb, fixture.source.id);
      expect(source).toMatchObject({
        ...expected,
        url: expectedUrl(fixture.source),
        leaseOwner: null,
        leaseExpiresAt: null,
      });
      const [run] = await testDb.select().from(scanRuns);
      expect(run?.status).toBe("running");
    } finally {
      await ingester.close();
      await observer.close();
    }
  });

  it("lets a complete fenced outcome commit first, then leaves the mutation authoritative", async () => {
    const fixture = await createFixture(`ingestion before ${label}`);
    const mutator = createPeerDatabase();
    const observer = createPeerDatabase();
    let mutation!: Promise<unknown>;
    try {
      await testDb.transaction(async (transaction) => {
        await markLightweightSourceAttemptedInTransaction(transaction, {
          fence: fixture.input.fence,
          attemptedAt: fixture.attemptedAt,
        });
        await ingestLightweightScrapeResultWithSourceScanInTransaction(transaction, fixture.input);
        await updateLightweightSourceHealthInTransaction(transaction, {
          fence: fixture.input.fence,
          health: {
            status: "healthy",
            consecutiveFailures: 0,
            consecutiveBudgetFailures: 0,
          },
          lastSucceededAt: fixture.observedAt,
          lastJobCount: 1,
        });
        mutation = apply(mutator, fixture.source.id);
        await waitForBlockedSourceQuery(observer);
      });
      await expect(mutation).resolves.toBeDefined();

      expect(await testDb.$count(sourceScans)).toBe(1);
      expect(await testDb.$count(jobs)).toBe(1);
      expect(await testDb.$count(jobVersions)).toBe(1);
      expect(await testDb.$count(jobEvents)).toBe(1);
      const source = await findSourceWithCompanyById(testDb, fixture.source.id);
      expect(source).toMatchObject({
        ...expected,
        url: expectedUrl(fixture.source),
        leaseOwner: null,
        leaseExpiresAt: null,
        lastAttemptedAt: fixture.attemptedAt,
        lastSucceededAt: fixture.observedAt,
        lastJobCount: 1,
        lastMatchAt: fixture.observedAt,
      });
      const [run] = await testDb.select().from(scanRuns);
      expect(run?.status).toBe("running");
    } finally {
      await mutator.close();
      await observer.close();
    }
  });
});
