import type { ScrapedJob, ValidatedUrl } from "@job-monitor/core";
import {
  completeScanRun,
  createCompany,
  createDatabase,
  createScanRun,
  createSource,
  findSourceWithCompanyById,
  jobEvents,
  jobs,
  jobVersions,
  leaseSources,
  ingestLightweightScrapeResultWithSourceScan,
  ingestLightweightScrapeResultWithSourceScanInTransaction,
  LightweightScanConflictError,
  markLightweightSourceAttempted,
  markLightweightSourceAttemptedInTransaction,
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
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const [row] = await observer.$client<{ blocked: number }[]>`
      select count(*)::int as blocked
      from pg_stat_activity
      where datname = current_database()
        and wait_event_type = 'Lock'
        and query ilike '%sources%'
    `;
    if ((row?.blocked ?? 0) > 0) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out waiting for source row lock contention");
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

    await expect(ingestLightweightScrapeResultWithSourceScan(testDb, invalid)).rejects.toThrow();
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
