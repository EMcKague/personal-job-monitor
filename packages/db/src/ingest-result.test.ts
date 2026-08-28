import { randomUUID } from "node:crypto";
import type { ScrapedJob, ScrapeResult } from "@job-monitor/core";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applyMigrations, testDb, truncateAll } from "../../../scripts/test-database";
import { createDatabase } from "./client";
import {
  createCompany,
  createSource,
  leaseSources,
  type SourceWithCompany,
} from "./company-source-repository";
import {
  BrowserIngestionConflictError,
  ingestBrowserScrapeResultInTransaction,
  ingestBrowserScrapeResultWithSourceScan,
  ingestScrapeResult,
  ingestScrapeResultWithSourceScan,
  type IngestScrapeResultInput,
  type IngestScrapeResultWithSourceScanInput,
} from "./ingest-result";
import {
  createScanRun,
  finalizeStaleBrowserRun,
  finalizeStaleBrowserRunInTransaction,
  recordSourceScan,
} from "./scan-repository";
import { jobEvents, jobs, jobVersions, notificationOutbox, sourceScans, sources } from "./schema";

const observedAt = new Date("2026-08-26T12:00:00Z");

let firstInput: IngestScrapeResultInput;

beforeAll(applyMigrations);
beforeEach(async () => {
  await truncateAll();
  const source = await createSourceWithCompany("Canopy", "standard");
  firstInput = await createInput(source, softwareJob());
});
afterAll(() => testDb.close());

function softwareJob(overrides: Partial<ScrapedJob> = {}): ScrapedJob {
  return {
    sourceJobId: "software-123",
    canonicalUrl: "https://jobs.example.com/software-123?utm_source=monitor",
    title: "Senior Software Engineer",
    locations: [{ label: "Lehi, Utah", city: "Lehi", region: "Utah", country: "United States" }],
    remoteStatus: "hybrid",
    compensation: {
      minimum: 140_000,
      maximum: 180_000,
      currency: "USD",
      interval: "year",
    },
    compensationText: "$140,000 - $180,000",
    descriptionHtml:
      "<h2>Minimum qualifications</h2><ul><li>Five years building web apps</li></ul>" +
      "<h2>Preferred qualifications</h2><ul><li>TypeScript experience</li></ul>",
    descriptionText: "adapter text is replaced by normalized HTML text",
    sourcePostedAt: "2026-08-25T10:00:00.000Z",
    sourceUpdatedAt: null,
    sourceValidThrough: null,
    ...overrides,
  };
}

async function createSourceWithCompany(
  name: string,
  kind: "standard" | "goal",
  runtime: "vercel" | "github_actions" = "vercel",
): Promise<SourceWithCompany> {
  const company = await createCompany(testDb, { name, kind });
  const source = await createSource(testDb, {
    companyId: company.id,
    name: `${name} jobs`,
    url: `https://careers.example.com/${name.toLowerCase()}`,
    adapterType: "greenhouse",
    runtime,
  });
  return { ...source, company };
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

async function createBrowserIngestInput(
  source: SourceWithCompany,
  scanRunId: string,
  job: ScrapedJob,
): Promise<IngestScrapeResultWithSourceScanInput> {
  const startedAt = new Date(observedAt.getTime() - 5_000);
  const finishedAt = new Date(observedAt.getTime() - 1_000);
  return {
    scanRunId,
    source,
    observedAt,
    result: {
      sourceId: source.id,
      adapterVersion: "browser-v1",
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      complete: true,
      emptyResultConfirmed: false,
      jobs: [job],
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
  };
}

async function createInput(
  source: SourceWithCompany,
  ...observedJobs: ScrapedJob[]
): Promise<IngestScrapeResultInput> {
  const sourceScanId = randomUUID();
  const startedAt = new Date(observedAt.getTime() - 5_000);
  const finishedAt = new Date(observedAt.getTime() - 1_000);

  const { run } = await createScanRun(testDb, {
    idempotencyKey: `test-${randomUUID()}`,
    runtime: "vercel",
    trigger: "manual",
    slot: "manual",
    startedAt,
    expectedSources: 1,
  });
  await testDb.insert(sourceScans).values(
    joblessSourceScanValues({
      id: sourceScanId,
      scanRunId: run.id,
      sourceId: source.id,
      startedAt,
      finishedAt,
      observedCount: observedJobs.length,
    }),
  );

  return {
    scanRunId: run.id,
    sourceScanId,
    source,
    observedAt,
    result: {
      sourceId: source.id,
      adapterVersion: "greenhouse-v1",
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      complete: true,
      emptyResultConfirmed: false,
      jobs: observedJobs,
      diagnostics: [],
    },
  };
}

function joblessSourceScanValues(input: {
  id: string;
  scanRunId: string;
  sourceId: string;
  startedAt: Date;
  finishedAt: Date;
  observedCount: number;
}) {
  return {
    ...input,
    adapterType: "greenhouse",
    durationMs: input.finishedAt.getTime() - input.startedAt.getTime(),
    complete: true,
    status: "healthy" as const,
    diagnostics: [],
  };
}

async function createEmptyInput(
  source: SourceWithCompany,
  options: { complete: boolean; emptyResultConfirmed: boolean },
): Promise<IngestScrapeResultInput> {
  const input = await createInput(source);
  return { ...input, result: { ...input.result, ...options } };
}

async function createAtomicEmptyInput(
  source: SourceWithCompany,
  diagnostics: ScrapeResult["diagnostics"],
): Promise<IngestScrapeResultWithSourceScanInput> {
  const startedAt = new Date(observedAt.getTime() - 5_000);
  const finishedAt = new Date(observedAt.getTime() - 1_000);
  const { run } = await createScanRun(testDb, {
    idempotencyKey: `atomic-empty-${randomUUID()}`,
    runtime: "vercel",
    trigger: "manual",
    slot: "manual",
    startedAt,
    expectedSources: 1,
  });
  return {
    scanRunId: run.id,
    source,
    observedAt,
    result: {
      sourceId: source.id,
      adapterVersion: "greenhouse-v1",
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      complete: true,
      emptyResultConfirmed: true,
      jobs: [],
      diagnostics,
    },
    sourceScan: {
      adapterType: source.adapterType,
      startedAt,
      finishedAt,
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      observedCount: 0,
      complete: true,
      status: "healthy",
      diagnostics,
    },
  };
}

async function countRows(table: typeof jobs | typeof jobVersions | typeof jobEvents) {
  const [row] = await testDb.select({ count: sql<number>`count(*)::int` }).from(table);
  return row?.count ?? 0;
}

async function getOnlyJob() {
  const rows = await testDb.select().from(jobs);
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

describe("transactional scrape-result ingestion", () => {
  it("atomically creates the source scan used by job versions and events", async () => {
    await testDb.delete(sourceScans);
    const startedAt = new Date(firstInput.result.startedAt);
    const finishedAt = new Date(firstInput.result.finishedAt);

    const persisted = await ingestScrapeResultWithSourceScan(testDb, {
      scanRunId: firstInput.scanRunId,
      source: firstInput.source,
      result: firstInput.result,
      observedAt: firstInput.observedAt,
      sourceScan: {
        adapterType: firstInput.source.adapterType,
        startedAt,
        finishedAt,
        durationMs: finishedAt.getTime() - startedAt.getTime(),
        observedCount: firstInput.result.jobs.length,
        complete: true,
        status: "healthy",
        diagnostics: [],
      },
    });

    expect(persisted.summary.discovered).toBe(1);
    const [storedScan] = await testDb.select().from(sourceScans);
    const [version] = await testDb.select().from(jobVersions);
    const [event] = await testDb.select().from(jobEvents);
    expect(storedScan?.id).toBe(persisted.sourceScan.id);
    expect(version?.sourceScanId).toBe(storedScan?.id);
    expect(event?.sourceScanId).toBe(storedScan?.id);
  });

  it("rolls back the source scan with failed ingestion so a terminal failure can be recorded afterward", async () => {
    await testDb.delete(sourceScans);
    const startedAt = new Date(firstInput.result.startedAt);
    const finishedAt = new Date(firstInput.result.finishedAt);
    const invalidRangeJob = softwareJob({
      sourceJobId: "overflow",
      canonicalUrl: "https://jobs.example.com/overflow",
      compensation: {
        minimum: 100_000_000_000_000,
        maximum: null,
        currency: "USD",
        interval: "year",
      },
    });

    await expect(
      ingestScrapeResultWithSourceScan(testDb, {
        scanRunId: firstInput.scanRunId,
        source: firstInput.source,
        result: { ...firstInput.result, jobs: [softwareJob(), invalidRangeJob] },
        observedAt: firstInput.observedAt,
        sourceScan: {
          adapterType: firstInput.source.adapterType,
          startedAt,
          finishedAt,
          durationMs: finishedAt.getTime() - startedAt.getTime(),
          observedCount: 2,
          complete: true,
          status: "healthy",
          diagnostics: [],
        },
      }),
    ).rejects.toThrow();

    expect(await testDb.select().from(sourceScans)).toHaveLength(0);
    expect(await testDb.select().from(jobs)).toHaveLength(0);
    await recordSourceScan(testDb, {
      scanRunId: firstInput.scanRunId,
      sourceId: firstInput.source.id,
      adapterType: firstInput.source.adapterType,
      startedAt,
      finishedAt,
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      observedCount: 2,
      complete: false,
      status: "warning",
      diagnostics: [{ category: "unexpected_error", message: "Ingestion failed" }],
    });
    expect(await testDb.select().from(sourceScans)).toEqual([
      expect.objectContaining({ complete: false, status: "warning", observedCount: 2 }),
    ]);
  });

  it("rejects the browser ingestion variant for a non-browser scan before writing", async () => {
    const input = await createAtomicEmptyInput(firstInput.source, []);
    const baseline = await testDb.$count(sourceScans);

    await expect(ingestBrowserScrapeResultWithSourceScan(testDb, input)).rejects.toMatchObject({
      code: "scan_not_browser",
    });
    expect(await testDb.$count(sourceScans)).toBe(baseline);
  });

  it("rejects browser ingestion without an unexpired source lease before writing", async () => {
    const source = await createSourceWithCompany(
      "Browser Expired Lease",
      "standard",
      "github_actions",
    );
    const { run } = await createScanRun(testDb, {
      idempotencyKey: "browser-expired-lease",
      runtime: "github_actions",
      trigger: "manual",
      startedAt: new Date(observedAt.getTime() - 60_000),
      expectedSources: 1,
    });
    await leaseSources(testDb, {
      runtime: "github_actions",
      scanRunId: run.id,
      requestedSourceId: source.id,
      limit: 1,
      now: new Date(observedAt.getTime() - 120_000),
      leaseMs: 60_000,
    });
    const input = await createBrowserIngestInput(source, run.id, softwareJob());
    const baseline = await testDb.$count(sourceScans);

    await expect(ingestBrowserScrapeResultWithSourceScan(testDb, input)).rejects.toMatchObject({
      code: "source_lease_inactive",
    });
    expect(await testDb.$count(sourceScans)).toBe(baseline);
  });

  it("lets browser ingestion holding the scan lock commit before stale finalization captures its event", async () => {
    const source = await createSourceWithCompany(
      "Browser Ingest Winner",
      "standard",
      "github_actions",
    );
    const { run } = await createScanRun(testDb, {
      idempotencyKey: "browser-ingest-wins",
      runtime: "github_actions",
      trigger: "schedule",
      startedAt: new Date(observedAt.getTime() - 21 * 60_000),
      expectedSources: 1,
    });
    await leaseSources(testDb, {
      runtime: "github_actions",
      scanRunId: run.id,
      requestedSourceId: source.id,
      limit: 1,
      now: new Date(observedAt.getTime() - 60_000),
      leaseMs: 120_000,
    });
    const input = await createBrowserIngestInput(source, run.id, softwareJob());
    const finalizer = createPeerDatabase();
    const observer = createPeerDatabase();
    let finalization!: ReturnType<typeof finalizeStaleBrowserRun>;
    try {
      await testDb.transaction(async (tx) => {
        await ingestBrowserScrapeResultInTransaction(tx, input);
        finalization = finalizeStaleBrowserRun(finalizer, {
          scanRunId: run.id,
          now: new Date(observedAt.getTime() + 120_001),
        });
        await waitForBlockedScanQuery(observer);
      });

      await expect(finalization).resolves.toMatchObject({ finalized: true });
      const [storedJob] = await testDb.select({ id: jobs.id }).from(jobs);
      const [outbox] = await testDb.select().from(notificationOutbox);
      expect(outbox?.payload).toEqual({ scanRunId: run.id, jobIds: [storedJob?.id] });
    } finally {
      await finalizer.close();
      await observer.close();
    }
  });

  it("rejects browser ingestion without writes when stale finalization holds and wins the scan lock", async () => {
    const source = await createSourceWithCompany(
      "Browser Finalizer Winner",
      "standard",
      "github_actions",
    );
    const { run } = await createScanRun(testDb, {
      idempotencyKey: "browser-finalizer-wins",
      runtime: "github_actions",
      trigger: "schedule",
      startedAt: new Date(observedAt.getTime() - 21 * 60_000),
      expectedSources: 1,
    });
    await leaseSources(testDb, {
      runtime: "github_actions",
      scanRunId: run.id,
      requestedSourceId: source.id,
      limit: 1,
      now: new Date(observedAt.getTime() - 60_000),
      leaseMs: 120_000,
    });
    const input = await createBrowserIngestInput(source, run.id, softwareJob());
    const accumulatedScan = await recordSourceScan(testDb, {
      scanRunId: run.id,
      sourceId: source.id,
      adapterType: source.adapterType,
      startedAt: new Date(observedAt.getTime() - 10_000),
      finishedAt: new Date(observedAt.getTime() - 9_000),
      durationMs: 1_000,
      observedCount: 1,
      complete: true,
      status: "healthy",
      diagnostics: [],
    });
    const [accumulatedJob] = await testDb
      .insert(jobs)
      .values({
        sourceId: source.id,
        companyId: source.company.id,
        sourceJobId: "accumulated-before-finalizer",
        canonicalUrl: "https://jobs.example.com/accumulated-before-finalizer",
        title: "Senior Software Engineer",
        titleFamily: "software_engineer",
        matchCategory: "apply_now",
        remoteStatus: "unknown",
        contentHash: "accumulated-before-finalizer",
      })
      .returning({ id: jobs.id });
    if (!accumulatedJob) throw new Error("accumulated job was not created");
    await testDb.insert(jobEvents).values({
      scanRunId: run.id,
      sourceScanId: accumulatedScan.id,
      jobId: accumulatedJob.id,
      eventType: "discovered",
      matchCategory: "apply_now",
      createdAt: observedAt,
    });
    const baseline = {
      sourceScans: await testDb.$count(sourceScans),
      jobs: await testDb.$count(jobs),
      jobVersions: await testDb.$count(jobVersions),
      jobEvents: await testDb.$count(jobEvents),
    };
    const ingester = createPeerDatabase();
    const observer = createPeerDatabase();
    let lateIngestion!: Promise<unknown>;
    try {
      await testDb.transaction(async (tx) => {
        await finalizeStaleBrowserRunInTransaction(tx, {
          scanRunId: run.id,
          now: new Date(observedAt.getTime() + 120_001),
        });
        lateIngestion = ingester.transaction((peerTx) =>
          ingestBrowserScrapeResultInTransaction(peerTx, input),
        );
        await waitForBlockedScanQuery(observer);
      });

      await expect(lateIngestion).rejects.toBeInstanceOf(BrowserIngestionConflictError);
      await expect(lateIngestion).rejects.toMatchObject({ code: "scan_already_finalized" });
      const [outbox] = await testDb.select().from(notificationOutbox);
      expect(outbox?.payload).toEqual({ scanRunId: run.id, jobIds: [accumulatedJob.id] });
      expect(await testDb.$count(sourceScans)).toBe(baseline.sourceScans);
      expect(await testDb.$count(jobs)).toBe(baseline.jobs);
      expect(await testDb.$count(jobVersions)).toBe(baseline.jobVersions);
      expect(await testDb.$count(jobEvents)).toBe(baseline.jobEvents);
    } finally {
      await ingester.close();
      await observer.close();
    }
  });

  it("creates one job, version, and discovered event", async () => {
    const summary = await ingestScrapeResult(testDb, firstInput);

    expect(summary).toMatchObject({
      discovered: 1,
      updated: 0,
      inactivated: 0,
      reactivated: 0,
    });
    expect(summary.newApplyNowJobIds).toHaveLength(1);
    expect(summary.newGoalJobIds).toEqual([]);
    expect(await countRows(jobs)).toBe(1);
    expect(await countRows(jobVersions)).toBe(1);
    expect(await countRows(jobEvents)).toBe(1);

    const stored = await getOnlyJob();
    expect(stored).toMatchObject({
      title: "Senior Software Engineer",
      titleFamily: "software-engineer",
      seniority: "senior",
      matchCategory: "apply_now",
      canonicalUrl: "https://jobs.example.com/software-123",
      minimumRequirements: ["Five years building web apps"],
      preferredQualifications: ["TypeScript experience"],
      qualificationConfidence: "high",
      active: true,
    });
    expect(summary.newApplyNowJobIds).toEqual([stored.id]);

    const [source] = await testDb.select().from(sources);
    expect(source?.lastMatchAt).toEqual(observedAt);
  });

  it("stores source expiry separately from source update time in current and historical rows", async () => {
    const sourceUpdatedAt = "2026-08-25T11:00:00.000Z";
    const sourceValidThrough = "2026-09-25T23:59:59.000Z";
    const input = await createInput(
      firstInput.source,
      softwareJob({ sourceUpdatedAt, sourceValidThrough }),
    );

    await ingestScrapeResult(testDb, input);

    const [current] = await testDb
      .select({
        sourceUpdatedAt: jobs.sourceUpdatedAt,
        sourceValidThrough: jobs.sourceValidThrough,
      })
      .from(jobs);
    const [version] = await testDb
      .select({
        sourceUpdatedAt: jobVersions.sourceUpdatedAt,
        sourceValidThrough: jobVersions.sourceValidThrough,
      })
      .from(jobVersions);
    expect(current).toEqual({
      sourceUpdatedAt: new Date(sourceUpdatedAt),
      sourceValidThrough: new Date(sourceValidThrough),
    });
    expect(version).toEqual(current);
  });

  it("updates expiry by observation chronology without creating content history or events", async () => {
    const initialExpiry = "2026-09-01T23:59:59.000Z";
    await ingestScrapeResult(
      testDb,
      await createInput(firstInput.source, softwareJob({ sourceValidThrough: initialExpiry })),
    );
    const laterAt = new Date("2026-08-26T13:00:00.000Z");
    const laterExpiry = "2026-10-01T23:59:59.000Z";
    const later = await createInput(
      firstInput.source,
      softwareJob({ sourceValidThrough: laterExpiry }),
    );

    const summary = await ingestScrapeResult(testDb, { ...later, observedAt: laterAt });

    expect(summary).toMatchObject({ discovered: 0, updated: 0, reactivated: 0 });
    expect(await countRows(jobVersions)).toBe(1);
    expect(await countRows(jobEvents)).toBe(1);
    expect((await getOnlyJob()).sourceValidThrough).toEqual(new Date(laterExpiry));
    const [historical] = await testDb.select().from(jobVersions);
    expect(historical?.sourceValidThrough).toEqual(new Date(initialExpiry));

    const stale = await createInput(
      firstInput.source,
      softwareJob({ sourceValidThrough: "2026-08-01T23:59:59.000Z" }),
    );
    await ingestScrapeResult(testDb, {
      ...stale,
      observedAt: new Date("2026-08-26T12:30:00.000Z"),
    });

    expect((await getOnlyJob()).sourceValidThrough).toEqual(new Date(laterExpiry));
    expect(await countRows(jobVersions)).toBe(1);
    expect(await countRows(jobEvents)).toBe(1);
  });

  it("is idempotent for an identical repeated observation", async () => {
    await ingestScrapeResult(testDb, firstInput);
    const repeatedInput = await createInput(firstInput.source, softwareJob());
    const laterObservation = new Date("2026-08-26T13:00:00Z");

    const repeated = await ingestScrapeResult(testDb, {
      ...repeatedInput,
      observedAt: laterObservation,
    });

    expect(repeated).toMatchObject({ discovered: 0, updated: 0, inactivated: 0 });
    expect(repeated.newApplyNowJobIds).toEqual([]);
    expect(await countRows(jobVersions)).toBe(1);
    expect(await countRows(jobEvents)).toBe(1);
    expect((await getOnlyJob()).lastSeenAt).toEqual(laterObservation);
  });

  it("adds a version and updated event when normalized content changes", async () => {
    await ingestScrapeResult(testDb, firstInput);
    const changedInput = await createInput(
      firstInput.source,
      softwareJob({ descriptionHtml: "<p>Changed description</p>" }),
    );

    const changed = await ingestScrapeResult(testDb, changedInput);

    expect(changed).toMatchObject({ discovered: 0, updated: 1, inactivated: 0 });
    expect(changed.newApplyNowJobIds).toEqual([]);
    expect(await countRows(jobVersions)).toBe(2);
    expect(await countRows(jobEvents)).toBe(2);
    expect((await getOnlyJob()).descriptionText).toBe("Changed description");
  });

  it("records an update when content returns to an existing historical version", async () => {
    await ingestScrapeResult(testDb, firstInput);
    await ingestScrapeResult(
      testDb,
      await createInput(
        firstInput.source,
        softwareJob({ descriptionHtml: "<p>Changed description</p>" }),
      ),
    );

    const reverted = await ingestScrapeResult(
      testDb,
      await createInput(firstInput.source, softwareJob()),
    );

    expect(reverted).toMatchObject({ discovered: 0, updated: 1 });
    expect(await countRows(jobVersions)).toBe(2);
    expect(await countRows(jobEvents)).toBe(3);
  });

  it("inactivates missing jobs only after a trusted complete result", async () => {
    await ingestScrapeResult(testDb, firstInput);
    const incomplete = await createEmptyInput(firstInput.source, {
      complete: false,
      emptyResultConfirmed: false,
    });

    expect(await ingestScrapeResult(testDb, incomplete)).toMatchObject({ inactivated: 0 });
    expect((await getOnlyJob()).active).toBe(true);

    const trustedEmpty = await createEmptyInput(firstInput.source, {
      complete: true,
      emptyResultConfirmed: true,
    });
    expect(await ingestScrapeResult(testDb, trustedEmpty)).toMatchObject({ inactivated: 1 });
    const stored = await getOnlyJob();
    expect(stored.active).toBe(false);
    expect(stored.inactiveAt).toEqual(observedAt);
    expect(await countRows(jobEvents)).toBe(2);
  });

  it.each(["zero_result_anomaly", "pagination_incomplete"] as const)(
    "does not reconcile ordinary ingestion when confirmed-empty has %s",
    async (category) => {
      await ingestScrapeResult(testDb, firstInput);
      const suspicious = await createEmptyInput(firstInput.source, {
        complete: true,
        emptyResultConfirmed: true,
      });
      suspicious.result.diagnostics = [
        { category, message: "result trust is broken", retryable: false },
      ];

      await expect(ingestScrapeResult(testDb, suspicious)).resolves.toMatchObject({
        inactivated: 0,
      });
      expect((await getOnlyJob()).active).toBe(true);
    },
  );

  it("allows ordinary confirmed-empty reconciliation with only qualification warnings", async () => {
    await ingestScrapeResult(testDb, firstInput);
    const warning = await createEmptyInput(firstInput.source, {
      complete: true,
      emptyResultConfirmed: true,
    });
    warning.result.diagnostics = [
      {
        category: "qualification_parse_warning",
        message: "requirements could not be split",
        retryable: false,
      },
    ];

    await expect(ingestScrapeResult(testDb, warning)).resolves.toMatchObject({ inactivated: 1 });
    expect((await getOnlyJob()).active).toBe(false);
  });

  it.each(["zero_result_anomaly", "pagination_incomplete"] as const)(
    "does not reconcile atomic source-scan ingestion when confirmed-empty has %s",
    async (category) => {
      await ingestScrapeResult(testDb, firstInput);
      const suspicious = await createAtomicEmptyInput(firstInput.source, [
        { category, message: "result trust is broken", retryable: false },
      ]);

      await expect(ingestScrapeResultWithSourceScan(testDb, suspicious)).resolves.toMatchObject({
        summary: { inactivated: 0 },
      });
      expect((await getOnlyJob()).active).toBe(true);
    },
  );

  it("allows atomic source-scan reconciliation with only qualification warnings", async () => {
    await ingestScrapeResult(testDb, firstInput);
    const warning = await createAtomicEmptyInput(firstInput.source, [
      {
        category: "qualification_parse_warning",
        message: "requirements could not be split",
        retryable: false,
      },
    ]);

    await expect(ingestScrapeResultWithSourceScan(testDb, warning)).resolves.toMatchObject({
      summary: { inactivated: 1 },
    });
    expect((await getOnlyJob()).active).toBe(false);
  });

  it("deduplicates jobs without source IDs by normalized canonical URL", async () => {
    const first = await createInput(
      firstInput.source,
      softwareJob({
        sourceJobId: null,
        canonicalUrl: "https://jobs.example.com/opening?utm_source=a",
      }),
    );
    const repeated = await createInput(
      firstInput.source,
      softwareJob({
        sourceJobId: null,
        canonicalUrl: "https://jobs.example.com/opening?utm_medium=b",
      }),
    );

    expect(await ingestScrapeResult(testDb, first)).toMatchObject({ discovered: 1 });
    expect(await ingestScrapeResult(testDb, repeated)).toMatchObject({ discovered: 0, updated: 0 });
    expect(await countRows(jobs)).toBe(1);
    expect(await countRows(jobVersions)).toBe(1);
  });

  it("keeps one stable-ID job when its canonical URL changes", async () => {
    await ingestScrapeResult(testDb, firstInput);
    const moved = await createInput(
      firstInput.source,
      softwareJob({ canonicalUrl: "https://jobs.example.com/software-123-new" }),
    );

    const summary = await ingestScrapeResult(testDb, moved);

    expect(summary).toMatchObject({ discovered: 0, updated: 1 });
    expect(await countRows(jobs)).toBe(1);
    expect(await getOnlyJob()).toMatchObject({
      sourceJobId: "software-123",
      canonicalUrl: "https://jobs.example.com/software-123-new",
    });
  });

  it("keeps distinct stable IDs that share a canonical URL, including concurrently", async () => {
    const firstStableComplete = await createInput(
      firstInput.source,
      softwareJob({ sourceJobId: "stable-a", canonicalUrl: "https://jobs.example.com/shared" }),
    );
    const secondStableComplete = await createInput(
      firstInput.source,
      softwareJob({
        sourceJobId: "stable-b",
        canonicalUrl: "https://jobs.example.com/shared",
        title: "Senior Web Developer",
      }),
    );
    const firstStable = {
      ...firstStableComplete,
      result: { ...firstStableComplete.result, complete: false },
    };
    const secondStable = {
      ...secondStableComplete,
      result: { ...secondStableComplete.result, complete: false },
    };
    const peerDb = createPeerDatabase();
    try {
      const [first, second] = await Promise.all([
        ingestScrapeResult(testDb, firstStable),
        ingestScrapeResult(peerDb, secondStable),
      ]);

      expect(first.discovered + second.discovered).toBe(2);
      expect(await countRows(jobs)).toBe(2);
      expect(await countRows(jobVersions)).toBe(2);
      expect(await countRows(jobEvents)).toBe(2);
      expect(
        (await testDb.select({ sourceJobId: jobs.sourceJobId }).from(jobs))
          .map(({ sourceJobId }) => sourceJobId)
          .sort(),
      ).toEqual(["stable-a", "stable-b"]);
    } finally {
      await peerDb.close();
    }
  });

  it("converges concurrent URL-fallback ingestion to one logical job", async () => {
    const fallbackInput = await createInput(
      firstInput.source,
      softwareJob({ sourceJobId: null, canonicalUrl: "https://jobs.example.com/fallback" }),
    );
    const peerDb = createPeerDatabase();
    try {
      const [first, second] = await Promise.all([
        ingestScrapeResult(testDb, fallbackInput),
        ingestScrapeResult(peerDb, fallbackInput),
      ]);

      expect(first.discovered + second.discovered).toBe(1);
      expect(await countRows(jobs)).toBe(1);
      expect(await countRows(jobVersions)).toBe(1);
      expect(await countRows(jobEvents)).toBe(1);
      expect((await getOnlyJob()).sourceJobId).toBeNull();
    } finally {
      await peerDb.close();
    }
  });

  it("creates and reloads only the fallback row when stable rows share its URL", async () => {
    const sharedUrl = "https://jobs.example.com/stable-and-fallback";
    const stableRows = await createInput(
      firstInput.source,
      softwareJob({ sourceJobId: "stable-one", canonicalUrl: sharedUrl }),
      softwareJob({
        sourceJobId: "stable-two",
        canonicalUrl: sharedUrl,
        title: "Senior Web Developer",
      }),
    );
    await ingestScrapeResult(testDb, stableRows);
    const fallbackComplete = await createInput(
      firstInput.source,
      softwareJob({ sourceJobId: null, canonicalUrl: sharedUrl }),
    );
    const fallback = {
      ...fallbackComplete,
      result: { ...fallbackComplete.result, complete: false },
    };
    const peerDb = createPeerDatabase();
    try {
      const [first, second] = await Promise.all([
        ingestScrapeResult(testDb, fallback),
        ingestScrapeResult(peerDb, fallback),
      ]);

      expect(first.discovered + second.discovered).toBe(1);
      const stored = await testDb.select({ id: jobs.id, sourceJobId: jobs.sourceJobId }).from(jobs);
      expect(stored).toHaveLength(3);
      expect(stored.filter(({ sourceJobId }) => sourceJobId === null)).toHaveLength(1);
      expect(
        stored
          .map(({ sourceJobId }) => sourceJobId)
          .filter((sourceJobId) => sourceJobId !== null)
          .sort(),
      ).toEqual(["stable-one", "stable-two"]);
      expect(await countRows(jobVersions)).toBe(3);
      expect(await countRows(jobEvents)).toBe(3);
    } finally {
      await peerDb.close();
    }
  });

  it("promotes a URL-fallback row when a stable ID later appears without rediscovery", async () => {
    const fallback = await createInput(
      firstInput.source,
      softwareJob({ sourceJobId: null, canonicalUrl: "https://jobs.example.com/promoted" }),
    );
    const first = await ingestScrapeResult(testDb, fallback);
    const originalId = first.newApplyNowJobIds[0];
    const stable = await createInput(
      firstInput.source,
      softwareJob({
        sourceJobId: "promoted-123",
        canonicalUrl: "https://jobs.example.com/promoted",
      }),
    );

    const promoted = await ingestScrapeResult(testDb, stable);

    expect(promoted).toMatchObject({ discovered: 0, updated: 0, reactivated: 0 });
    expect(promoted.newApplyNowJobIds).toEqual([]);
    expect(await countRows(jobs)).toBe(1);
    expect(await countRows(jobVersions)).toBe(1);
    expect(await countRows(jobEvents)).toBe(1);
    expect(await getOnlyJob()).toMatchObject({ id: originalId, sourceJobId: "promoted-123" });
  });

  it("reactivates a returning job without treating it as newly discovered", async () => {
    await ingestScrapeResult(testDb, firstInput);
    await ingestScrapeResult(
      testDb,
      await createEmptyInput(firstInput.source, {
        complete: true,
        emptyResultConfirmed: true,
      }),
    );
    const returning = await createInput(firstInput.source, softwareJob());

    const summary = await ingestScrapeResult(testDb, returning);

    expect(summary).toMatchObject({ discovered: 0, updated: 0, inactivated: 0, reactivated: 1 });
    expect(summary.newApplyNowJobIds).toEqual([]);
    expect((await getOnlyJob()).active).toBe(true);
    expect((await getOnlyJob()).inactiveAt).toBeNull();
    expect(await countRows(jobVersions)).toBe(1);
    expect(await countRows(jobEvents)).toBe(3);
  });

  it("classifies newly discovered matches at goal companies for digest-only delivery", async () => {
    const goalSource = await createSourceWithCompany("Google", "goal");
    const goalInput = await createInput(goalSource, softwareJob());

    const summary = await ingestScrapeResult(testDb, goalInput);

    const stored = await getOnlyJob();
    expect(stored.matchCategory).toBe("goal");
    expect(summary.newApplyNowJobIds).toEqual([]);
    expect(summary.newGoalJobIds).toEqual([stored.id]);
  });

  it("does not inactivate jobs after a suspicious unconfirmed zero result", async () => {
    await ingestScrapeResult(testDb, firstInput);
    const suspiciousZero = await createEmptyInput(firstInput.source, {
      complete: true,
      emptyResultConfirmed: false,
    });

    const summary = await ingestScrapeResult(testDb, suspiciousZero);

    expect(summary.inactivated).toBe(0);
    expect((await getOnlyJob()).active).toBe(true);
  });

  it("keeps observation, match, and active lifecycle state monotonic for stale results", async () => {
    const latestAt = new Date("2026-08-26T14:00:00Z");
    await ingestScrapeResult(testDb, { ...firstInput, observedAt: latestAt });
    const staleAt = new Date("2026-08-26T13:00:00Z");
    const stale = await createInput(
      firstInput.source,
      softwareJob(),
      softwareJob({
        sourceJobId: "stale-new-match",
        canonicalUrl: "https://jobs.example.com/stale-new-match",
      }),
    );

    await ingestScrapeResult(testDb, { ...stale, observedAt: staleAt });

    const [original] = await testDb.select().from(jobs).where(eq(jobs.sourceJobId, "software-123"));
    const [source] = await testDb
      .select()
      .from(sources)
      .where(eq(sources.id, firstInput.source.id));
    expect(original?.lastSeenAt).toEqual(latestAt);
    expect(source?.lastMatchAt).toEqual(latestAt);

    const staleEmpty = await createEmptyInput(firstInput.source, {
      complete: true,
      emptyResultConfirmed: true,
    });
    const reconciled = await ingestScrapeResult(testDb, { ...staleEmpty, observedAt: staleAt });
    expect(reconciled.inactivated).toBe(1);
    expect(
      (await testDb.select().from(jobs).where(eq(jobs.sourceJobId, "software-123")))[0]?.active,
    ).toBe(true);
  });

  it("stores stale changed content as history without replacing current job state", async () => {
    const latestAt = new Date("2026-08-26T14:00:00Z");
    const latest = await createInput(
      firstInput.source,
      softwareJob({
        canonicalUrl: "https://jobs.example.com/current",
        title: "Principal Software Engineer",
        descriptionHtml: "<p>Newest current description</p>",
      }),
    );
    await ingestScrapeResult(testDb, { ...latest, observedAt: latestAt });
    const beforeStale = await getOnlyJob();
    const stale = await createInput(
      firstInput.source,
      softwareJob({
        canonicalUrl: "https://jobs.example.com/stale",
        title: "Senior Web Developer",
        descriptionHtml: "<p>Older stale description</p>",
      }),
    );

    const summary = await ingestScrapeResult(testDb, {
      ...stale,
      observedAt: new Date("2026-08-26T13:00:00Z"),
    });

    expect(summary).toMatchObject({ discovered: 0, updated: 0, reactivated: 0 });
    expect(await getOnlyJob()).toMatchObject({
      id: beforeStale.id,
      canonicalUrl: "https://jobs.example.com/current",
      title: "Principal Software Engineer",
      titleFamily: "software-engineer",
      seniority: "principal",
      descriptionText: "Newest current description",
      contentHash: beforeStale.contentHash,
      lastSeenAt: latestAt,
      active: true,
      inactiveAt: null,
    });
    expect(await countRows(jobVersions)).toBe(2);
    expect(await countRows(jobEvents)).toBe(1);
  });

  it("does not let stale presence reverse a newer inactivation", async () => {
    const latestSeenAt = new Date("2026-08-26T14:00:00Z");
    await ingestScrapeResult(testDb, { ...firstInput, observedAt: latestSeenAt });
    const inactiveAt = new Date("2026-08-26T15:00:00Z");
    const missing = await createEmptyInput(firstInput.source, {
      complete: true,
      emptyResultConfirmed: true,
    });
    await ingestScrapeResult(testDb, { ...missing, observedAt: inactiveAt });
    const stale = await createInput(
      firstInput.source,
      softwareJob({ descriptionHtml: "<p>Stale returning content</p>" }),
    );

    const summary = await ingestScrapeResult(testDb, {
      ...stale,
      observedAt: new Date("2026-08-26T13:00:00Z"),
    });

    expect(summary).toMatchObject({ discovered: 0, updated: 0, reactivated: 0 });
    expect(await getOnlyJob()).toMatchObject({
      active: false,
      inactiveAt,
      lastSeenAt: latestSeenAt,
      descriptionText:
        "Minimum qualifications Five years building web apps Preferred qualifications TypeScript experience",
    });
    expect(await countRows(jobVersions)).toBe(2);
    expect(await countRows(jobEvents)).toBe(2);
  });

  it("applies a genuinely newer update even when its version was first seen stale", async () => {
    const latest = await createInput(
      firstInput.source,
      softwareJob({ descriptionHtml: "<p>Current version</p>" }),
    );
    await ingestScrapeResult(testDb, {
      ...latest,
      observedAt: new Date("2026-08-26T14:00:00Z"),
    });
    const alternate = await createInput(
      firstInput.source,
      softwareJob({ descriptionHtml: "<p>Alternate version</p>" }),
    );
    await ingestScrapeResult(testDb, {
      ...alternate,
      observedAt: new Date("2026-08-26T13:00:00Z"),
    });

    const newer = await ingestScrapeResult(testDb, {
      ...alternate,
      observedAt: new Date("2026-08-26T15:00:00Z"),
    });

    expect(newer).toMatchObject({ discovered: 0, updated: 1, reactivated: 0 });
    expect(await getOnlyJob()).toMatchObject({
      descriptionText: "Alternate version",
      lastSeenAt: new Date("2026-08-26T15:00:00Z"),
    });
    expect(await countRows(jobVersions)).toBe(2);
    expect(await countRows(jobEvents)).toBe(2);
  });

  it("persists excluded developer-adjacent jobs without reporting them as matches", async () => {
    const excludedInput = await createInput(
      firstInput.source,
      softwareJob({ sourceJobId: "qa-123", title: "Senior QA Test Engineer" }),
    );

    const summary = await ingestScrapeResult(testDb, excludedInput);

    expect(summary).toMatchObject({ discovered: 1 });
    expect(summary.newApplyNowJobIds).toEqual([]);
    expect(summary.newGoalJobIds).toEqual([]);
    expect((await getOnlyJob()).matchCategory).toBe("excluded");
    const [source] = await testDb
      .select()
      .from(sources)
      .where(eq(sources.id, firstInput.source.id));
    expect(source?.lastMatchAt).toBeNull();
  });

  it("rolls back the first job when a second scraped job cannot be persisted", async () => {
    const invalidResult: ScrapeResult = {
      ...firstInput.result,
      jobs: [
        softwareJob(),
        softwareJob({
          sourceJobId: "invalid",
          canonicalUrl: "https://jobs.example.com/invalid",
          compensation: {
            minimum: 100_000_000_000_000,
            maximum: 100_000_000_000_000,
            currency: "USD",
            interval: "year",
          },
        }),
      ],
    };

    await expect(
      ingestScrapeResult(testDb, { ...firstInput, result: invalidResult }),
    ).rejects.toThrow();
    expect(await countRows(jobs)).toBe(0);
    expect(await countRows(jobVersions)).toBe(0);
    expect(await countRows(jobEvents)).toBe(0);
  });

  it("handles identical concurrent ingestion without duplicate rows or errors", async () => {
    const peerDb = createPeerDatabase();
    try {
      const concurrentInput = await createInput(firstInput.source, softwareJob());

      const [first, second] = await Promise.all([
        ingestScrapeResult(testDb, concurrentInput),
        ingestScrapeResult(peerDb, concurrentInput),
      ]);

      expect(first.discovered + second.discovered).toBe(1);
      expect(first.newApplyNowJobIds.length + second.newApplyNowJobIds.length).toBe(1);
      expect(await countRows(jobs)).toBe(1);
      expect(await countRows(jobVersions)).toBe(1);
      expect(await countRows(jobEvents)).toBe(1);
    } finally {
      await peerDb.close();
    }
  });
});

function createPeerDatabase() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is required");
  return createDatabase(url);
}
