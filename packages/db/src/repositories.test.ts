import { createHash, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  companies,
  jobEvents,
  jobs,
  notificationOutbox,
  notifications,
  scanRuns,
  sources,
} from "./schema";
import {
  archiveSource,
  createCompany,
  createSource,
  leaseSources,
  listSources,
  releaseSourceLease,
  updateSource,
} from "./company-source-repository";
import {
  completeScanRun,
  completeScanRunInTransaction,
  createScanRun,
  finalizeLightweightScanRun,
  finalizeStaleBrowserRun,
  finalizeStaleBrowserRunInTransaction,
  finalizeStaleScanRun,
  listStaleBrowserRunIds,
  listStaleScanRunIds,
  recordSourceScan,
} from "./scan-repository";
import {
  claimOutbox,
  enqueueOutbox,
  markOutboxDelivered,
  markOutboxFailed,
  materializeOutboxMessage,
  renewOutboxClaimForSend,
} from "./notification-repository";
import { applyMigrations, testDb, truncateAll } from "../../../scripts/test-database";
import { createDatabase } from "./client";

const noon = new Date("2026-08-26T12:00:00Z");

beforeAll(applyMigrations);
beforeEach(truncateAll);
afterAll(() => testDb.close());

async function createActiveSource(name = "Canopy", runtime = "vercel" as const) {
  const company = await createCompany(testDb, { name, kind: "standard" });
  const source = await createSource(testDb, {
    companyId: company.id,
    name: `${name} jobs`,
    url: `https://example.com/${name.toLowerCase().replace(/\s+/g, "-")}/jobs`,
    adapterType: "static-html",
    runtime,
  });
  return { company, source };
}

function createPeerDatabase() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is required");
  return createDatabase(url);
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

function withForgedTerminalCounts(
  input: Parameters<typeof completeScanRun>[1],
  counts: { expectedSources: number; completedSources: number },
) {
  return { ...input, ...counts };
}

describe("company and source repository", () => {
  it("archives a source without deleting its company or source history", async () => {
    const { company, source } = await createActiveSource("Podium");

    await archiveSource(testDb, source.id, noon);

    const [storedSource] = await testDb.select().from(sources);
    const [storedCompany] = await testDb.select().from(companies);
    expect(storedSource?.archivedAt).toEqual(noon);
    expect(storedSource?.active).toBe(false);
    expect(storedCompany?.id).toBe(company.id);
    expect(storedCompany?.archivedAt).toBeNull();
  });

  it("uses normalized active company names as idempotent identity", async () => {
    const first = await createCompany(testDb, { name: "  Acme   Health ", kind: "standard" });
    const second = await createCompany(testDb, { name: "acme health", kind: "standard" });

    expect(second.id).toBe(first.id);
    expect(await testDb.select().from(companies)).toHaveLength(1);
  });

  it("permits reuse of a company name after the historical row is archived", async () => {
    const first = await createCompany(testDb, { name: "Acme", kind: "standard" });
    await testDb.update(companies).set({ archivedAt: noon }).where(eq(companies.id, first.id));

    const second = await createCompany(testDb, { name: " ACME ", kind: "goal" });

    expect(second.id).not.toBe(first.id);
    expect(await testDb.select().from(companies)).toHaveLength(2);
  });

  it("uses normalized active source URLs as idempotent identity", async () => {
    const company = await createCompany(testDb, { name: "Podium", kind: "standard" });
    const first = await createSource(testDb, {
      companyId: company.id,
      name: "Podium jobs",
      url: "https://EXAMPLE.com/jobs/",
      adapterType: "greenhouse",
      runtime: "vercel",
    });
    const second = await createSource(testDb, {
      companyId: company.id,
      name: "Ignored duplicate",
      url: "https://example.com/jobs",
      adapterType: "greenhouse",
      runtime: "vercel",
    });

    expect(second.id).toBe(first.id);
    expect(await testDb.select().from(sources)).toHaveLength(1);
  });

  it("preserves case-sensitive URL paths in source identity", async () => {
    const company = await createCompany(testDb, { name: "Path Case", kind: "standard" });
    const input = {
      companyId: company.id,
      name: "Path Case jobs",
      adapterType: "static-html",
      runtime: "vercel" as const,
    };

    const first = await createSource(testDb, { ...input, url: "https://example.com/Jobs" });
    const second = await createSource(testDb, { ...input, url: "https://example.com/jobs" });

    expect(second.id).not.toBe(first.id);
    expect(await testDb.select().from(sources)).toHaveLength(2);
  });

  it("normalizes a default HTTPS port and uniquely stores the canonical URL", async () => {
    const company = await createCompany(testDb, { name: "Default Port", kind: "standard" });
    const values = {
      companyId: company.id,
      name: "Default Port jobs",
      detectedAdapterType: "static-html",
      detectedRuntime: "vercel" as const,
      adapterType: "static-html",
      runtime: "vercel" as const,
    };

    const [stored] = await testDb
      .insert(sources)
      .values({ ...values, url: "https://example.com:443/jobs" })
      .returning();
    expect(stored?.url).toBe("https://example.com/jobs");

    await expect(
      testDb.insert(sources).values({ ...values, url: "https://example.com/jobs" }),
    ).rejects.toThrow();
  });

  it("preserves a trailing slash inside source URL query values", async () => {
    const company = await createCompany(testDb, { name: "Query Slash", kind: "standard" });
    const input = {
      companyId: company.id,
      name: "Query Slash jobs",
      adapterType: "static-html",
      runtime: "vercel" as const,
    };

    const withSlash = await createSource(testDb, {
      ...input,
      url: "https://example.com/jobs?next=/",
    });
    const withoutSlash = await createSource(testDb, {
      ...input,
      url: "https://example.com/jobs?next=",
    });

    expect(withSlash.id).not.toBe(withoutSlash.id);
    expect(withSlash.url).toBe("https://example.com/jobs?next=/");
  });

  it.each([
    ["empty query marker", "https://example.com/jobs?", "https://example.com/jobs"],
    ["zero-padded default port", "https://example.com:0443/jobs", "https://example.com/jobs"],
    [
      "zero-padded nondefault port",
      "https://example.com:0444/jobs",
      "https://example.com:444/jobs",
    ],
    ["default port", "https://example.com:443/jobs", "https://example.com/jobs"],
    ["raw path whitespace", "https://example.com/a b", "https://example.com/a%20b"],
    ["percent-encoded path", "https://example.com/a%20b", "https://example.com/a%20b"],
    ["query value slash", "https://example.com/jobs?next=/", "https://example.com/jobs?next=/"],
  ])(
    "normalizes %s through the same repository and direct-write path",
    async (label, inputUrl, canonicalUrl) => {
      const company = await createCompany(testDb, { name: `Canonical ${label}`, kind: "standard" });
      const values = {
        companyId: company.id,
        name: `${label} jobs`,
        detectedAdapterType: "static-html",
        detectedRuntime: "vercel" as const,
        adapterType: "static-html",
        runtime: "vercel" as const,
      };

      const [direct] = await testDb
        .insert(sources)
        .values({ ...values, url: inputUrl, archivedAt: noon })
        .returning();
      const repository = await createSource(testDb, {
        companyId: company.id,
        name: `${label} repository jobs`,
        url: inputUrl,
        adapterType: "static-html",
        runtime: "vercel",
      });

      expect(direct?.url).toBe(canonicalUrl);
      expect(repository.url).toBe(canonicalUrl);
      await expect(testDb.insert(sources).values({ ...values, url: inputUrl })).rejects.toThrow();
      expect(
        (await testDb.select().from(sources)).filter((row) => row.archivedAt === null),
      ).toHaveLength(1);
    },
  );

  it.each([
    ["non-HTTPS scheme", "http://example.com/jobs"],
    ["credentials", "https://user@example.com/jobs"],
    ["dot-segment path", "https://example.com/a/../jobs"],
    ["percent-encoded dot-segment path", "https://example.com/a/%2e%2e/jobs"],
    ["backslash path", "https://example.com\\jobs"],
    ["underscore host", "https://jobs_example.com/jobs"],
  ])("rejects %s through both repository and direct writes", async (label, inputUrl) => {
    const company = await createCompany(testDb, { name: `Rejected ${label}`, kind: "standard" });
    const values = {
      companyId: company.id,
      name: `${label} jobs`,
      url: inputUrl,
      detectedAdapterType: "static-html",
      detectedRuntime: "vercel" as const,
      adapterType: "static-html",
      runtime: "vercel" as const,
    };

    await expect(testDb.insert(sources).values(values)).rejects.toThrow();
    await expect(
      createSource(testDb, {
        companyId: company.id,
        name: `${label} repository jobs`,
        url: inputUrl,
        adapterType: "static-html",
        runtime: "vercel",
      }),
    ).rejects.toThrow();
  });

  it("installs the database URL normalization function and trigger", async () => {
    const [objects] = await testDb.execute(sql`
      select
        to_regprocedure('normalize_source_url(text)')::text as function_name,
        exists(
          select 1 from pg_trigger
          where tgname = 'sources_normalize_url_trigger' and not tgisinternal
        ) as trigger_exists
    `);

    expect(objects).toEqual({
      function_name: "normalize_source_url(text)",
      trigger_exists: true,
    });
  });

  it("normalizes source URLs on direct and repository updates", async () => {
    const { source } = await createActiveSource("Update URL");

    const [direct] = await testDb
      .update(sources)
      .set({ url: "https://EXAMPLE.com:0443/updated/?" })
      .where(eq(sources.id, source.id))
      .returning();
    const repository = await updateSource(testDb, source.id, {
      url: "https://EXAMPLE.com:0444/updated-again/",
    });

    expect(direct?.url).toBe("https://example.com/updated");
    expect(repository.url).toBe("https://example.com:444/updated-again");
  });

  it("resolves concurrent source onboarding to one active URL identity", async () => {
    const company = await createCompany(testDb, { name: "Concurrent", kind: "standard" });
    const peer = createPeerDatabase();
    const input = {
      companyId: company.id,
      name: "Concurrent jobs",
      url: "https://example.com/concurrent/jobs",
      adapterType: "static-html",
      runtime: "vercel" as const,
    };
    try {
      const [first, second] = await Promise.all([
        createSource(testDb, input),
        createSource(peer, { ...input, url: "https://EXAMPLE.com/concurrent/jobs/" }),
      ]);
      expect(second.id).toBe(first.id);
      expect(await testDb.select().from(sources)).toHaveLength(1);
    } finally {
      await peer.close();
    }
  });

  it("initializes detection and effective classification together", async () => {
    const { source } = await createActiveSource();

    expect(source.detectedAdapterType).toBe("static-html");
    expect(source.adapterType).toBe("static-html");
    expect(source.detectedRuntime).toBe("vercel");
    expect(source.runtime).toBe("vercel");
  });

  it("throws when updating or archiving an unknown source", async () => {
    const id = randomUUID();

    await expect(updateSource(testDb, id, { status: "paused" })).rejects.toThrow(id);
    await expect(archiveSource(testDb, id, noon)).rejects.toThrow(id);
  });

  it("lists sources with their company and applies active filters", async () => {
    const { source } = await createActiveSource();
    await updateSource(testDb, source.id, { status: "warning" });

    const listed = await listSources(testDb, {
      runtime: "vercel",
      status: "warning",
      active: true,
    });

    expect(listed).toHaveLength(1);
    expect(listed[0]?.company.name).toBe("Canopy");
  });
});

describe("source leases", () => {
  it("leases one eligible active source only once", async () => {
    await createActiveSource();

    const first = await leaseSources(testDb, {
      runtime: "vercel",
      scanRunId: randomUUID(),
      limit: 10,
      now: noon,
      leaseMs: 300_000,
    });
    const second = await leaseSources(testDb, {
      runtime: "vercel",
      scanRunId: randomUUID(),
      limit: 10,
      now: new Date(noon.getTime() + 1_000),
      leaseMs: 300_000,
    });

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(0);
  });

  it("atomically leases with two concurrent database clients", async () => {
    await createActiveSource();
    const peer = createPeerDatabase();
    try {
      const results = await Promise.all([
        leaseSources(testDb, {
          runtime: "vercel",
          scanRunId: randomUUID(),
          limit: 1,
          now: noon,
          leaseMs: 300_000,
        }),
        leaseSources(peer, {
          runtime: "vercel",
          scanRunId: randomUUID(),
          limit: 1,
          now: noon,
          leaseMs: 300_000,
        }),
      ]);
      expect(results.flat()).toHaveLength(1);
    } finally {
      await peer.close();
    }
  });

  it("leases only the requested source and caps a requested lease at one", async () => {
    const first = await createActiveSource("Requested First");
    const requested = await createActiveSource("Requested Second");

    const leased = await leaseSources(testDb, {
      runtime: "vercel",
      scanRunId: randomUUID(),
      requestedSourceId: requested.source.id,
      limit: 100,
      now: noon,
      leaseMs: 300_000,
    });

    expect(leased.map(({ id }) => id)).toEqual([requested.source.id]);
    const [storedFirst] = await testDb
      .select()
      .from(sources)
      .where(eq(sources.id, first.source.id));
    expect(storedFirst?.leaseOwner).toBeNull();
  });

  it("atomically gives one concurrent caller the requested source and never substitutes another", async () => {
    const requested = await createActiveSource("Concurrent Requested");
    const unrelated = await createActiveSource("Concurrent Unrelated");
    const peer = createPeerDatabase();
    try {
      const scanRunIds = [randomUUID(), randomUUID()];
      const results = await Promise.all(
        scanRunIds.map((scanRunId, index) =>
          leaseSources(index === 0 ? testDb : peer, {
            runtime: "vercel",
            scanRunId,
            requestedSourceId: requested.source.id,
            limit: 100,
            now: noon,
            leaseMs: 300_000,
          }),
        ),
      );

      expect(results.flat().map(({ id }) => id)).toEqual([requested.source.id]);
      expect(results.flat().some(({ id }) => id === unrelated.source.id)).toBe(false);
      const [storedUnrelated] = await testDb
        .select()
        .from(sources)
        .where(eq(sources.id, unrelated.source.id));
      expect(storedUnrelated?.leaseOwner).toBeNull();
    } finally {
      await peer.close();
    }
  });

  it("persists a durable run's leased count immediately and never leases to a terminal run", async () => {
    const first = await createActiveSource("Durable Lease First");
    const second = await createActiveSource("Durable Lease Second");
    const { run } = await createScanRun(testDb, {
      idempotencyKey: "durable-lease-history",
      runtime: "vercel",
      trigger: "manual",
      startedAt: noon,
      expectedSources: 0,
    });

    await expect(
      leaseSources(testDb, {
        runtime: "vercel",
        scanRunId: run.id,
        requestedSourceId: first.source.id,
        limit: 100,
        now: noon,
        leaseMs: 300_000,
      }),
    ).resolves.toHaveLength(1);
    const [leasedRun] = await testDb.select().from(scanRuns).where(eq(scanRuns.id, run.id));
    expect(leasedRun?.expectedSources).toBe(1);

    await completeScanRun(
      testDb,
      withForgedTerminalCounts(
        { id: run.id, status: "failed", finishedAt: noon, summary: {} },
        { expectedSources: 0, completedSources: 0 },
      ),
    );
    const [terminalRun] = await testDb.select().from(scanRuns).where(eq(scanRuns.id, run.id));
    expect(terminalRun).toMatchObject({
      status: "failed",
      expectedSources: 1,
      completedSources: 0,
    });
    await expect(
      leaseSources(testDb, {
        runtime: "vercel",
        scanRunId: run.id,
        requestedSourceId: second.source.id,
        limit: 100,
        now: noon,
        leaseMs: 300_000,
      }),
    ).resolves.toEqual([]);
    const [storedSecond] = await testDb
      .select()
      .from(sources)
      .where(eq(sources.id, second.source.id));
    expect(storedSecond?.leaseOwner).toBeNull();
  });

  it.each(["paused", "unsupported", "policy_blocked", "cost_blocked"] as const)(
    "does not lease a %s source",
    async (status) => {
      const { source } = await createActiveSource(status);
      await updateSource(testDb, source.id, { status });

      const leased = await leaseSources(testDb, {
        runtime: "vercel",
        scanRunId: randomUUID(),
        limit: 10,
        now: noon,
        leaseMs: 300_000,
      });

      expect(leased).toHaveLength(0);
    },
  );

  it("releases a lease only for its current owner and throws for unknown sources", async () => {
    const { source } = await createActiveSource();
    const owner = randomUUID();
    await leaseSources(testDb, {
      runtime: "vercel",
      scanRunId: owner,
      limit: 1,
      now: noon,
      leaseMs: 1,
    });

    await expect(releaseSourceLease(testDb, source.id, "someone-else")).rejects.toThrow(source.id);
    await releaseSourceLease(testDb, source.id, owner);
    await expect(releaseSourceLease(testDb, randomUUID(), owner)).rejects.toThrow();
  });
});

describe("scan repository", () => {
  it("atomically stages a sorted lightweight immediate outbox and returns it idempotently", async () => {
    const first = await createActiveSource("Lightweight durable first");
    const second = await createActiveSource("Lightweight durable second");
    const { run } = await createScanRun(testDb, {
      idempotencyKey: "lightweight:durable-mixed",
      runtime: "vercel",
      trigger: "manual",
      startedAt: noon,
      expectedSources: 3,
    });
    const successfulScan = await recordSourceScan(testDb, {
      scanRunId: run.id,
      sourceId: first.source.id,
      adapterType: first.source.adapterType,
      startedAt: noon,
      finishedAt: new Date(noon.getTime() + 1_000),
      durationMs: 1_000,
      observedCount: 3,
      complete: true,
      status: "healthy",
      diagnostics: [],
    });
    await recordSourceScan(testDb, {
      scanRunId: run.id,
      sourceId: second.source.id,
      adapterType: second.source.adapterType,
      startedAt: noon,
      finishedAt: new Date(noon.getTime() + 1_000),
      durationMs: 1_000,
      observedCount: 0,
      complete: false,
      status: "warning",
      diagnostics: [],
    });
    const applyNowIds = [
      "10000000-0000-4000-8000-000000000001",
      "10000000-0000-4000-8000-000000000002",
    ];
    const goalId = "10000000-0000-4000-8000-000000000003";
    await testDb.insert(jobs).values(
      [applyNowIds[1], goalId, applyNowIds[0]].map((id) => ({
        id,
        sourceId: first.source.id,
        companyId: first.company.id,
        sourceJobId: id,
        canonicalUrl: `https://example.com/jobs/${id}`,
        title: `Job ${id}`,
        matchCategory: id === goalId ? ("goal" as const) : ("apply_now" as const),
        contentHash: id,
      })),
    );
    await testDb.insert(jobEvents).values(
      [applyNowIds[1], goalId, applyNowIds[0]].map((jobId) => ({
        scanRunId: run.id,
        sourceScanId: successfulScan.id,
        jobId,
        eventType: "discovered" as const,
        matchCategory: jobId === goalId ? ("goal" as const) : ("apply_now" as const),
        createdAt: noon,
      })),
    );

    const firstResult = await finalizeLightweightScanRun(testDb, {
      scanRunId: run.id,
      finishedAt: new Date(noon.getTime() + 2_000),
    });
    const duplicateResult = await finalizeLightweightScanRun(testDb, {
      scanRunId: run.id,
      finishedAt: new Date(noon.getTime() + 3_000),
    });

    expect(firstResult).toMatchObject({
      finalized: true,
      run: { status: "partial", expectedSources: 3, completedSources: 2 },
      summary: {
        sourcesSucceeded: 1,
        sourcesFailed: 2,
        newApplyNowJobIds: applyNowIds,
        newGoalJobIds: [goalId],
      },
    });
    expect(duplicateResult).toEqual({
      finalized: false,
      run: firstResult.run,
      summary: firstResult.summary,
    });
    expect(await testDb.select().from(notificationOutbox)).toEqual([
      expect.objectContaining({
        type: "immediate",
        payload: { scanRunId: run.id, jobIds: applyNowIds },
        status: "pending",
        nextAttemptAt: new Date(noon.getTime() + 2_000),
      }),
    ]);
  });

  it.each([
    { expectedSources: 0, status: "complete", sourcesFailed: 0 },
    { expectedSources: 2, status: "failed", sourcesFailed: 2 },
  ] as const)(
    "finalizes zero durable outcomes with expected=$expectedSources as $status",
    async ({ expectedSources, status, sourcesFailed }) => {
      const { run } = await createScanRun(testDb, {
        idempotencyKey: `lightweight:durable-zero:${expectedSources}`,
        runtime: "vercel",
        trigger: "manual",
        startedAt: noon,
        expectedSources,
      });

      const result = await finalizeLightweightScanRun(testDb, {
        scanRunId: run.id,
        finishedAt: new Date(noon.getTime() + 1_000),
      });

      expect(result).toMatchObject({
        finalized: true,
        run: { status, expectedSources, completedSources: 0 },
        summary: {
          sourcesSucceeded: 0,
          sourcesFailed,
          newApplyNowJobIds: [],
          newGoalJobIds: [],
        },
      });
    },
  );

  it("creates one scan run for an idempotency key and derives zero terminal counts", async () => {
    const input = {
      idempotencyKey: "vercel:2026-08-26:12:00",
      runtime: "vercel" as const,
      trigger: "schedule" as const,
      slot: "12:00",
      localDate: "2026-08-26",
      startedAt: noon,
      expectedSources: 0,
    };
    const first = await createScanRun(testDb, input);
    const second = await createScanRun(testDb, input);
    const completed = await completeScanRun(
      testDb,
      withForgedTerminalCounts(
        {
          id: first.run.id,
          status: "complete",
          finishedAt: new Date(noon.getTime() + 1_000),
          summary: { discovered: 2 },
        },
        { expectedSources: 99, completedSources: 99 },
      ),
    );

    expect(first.created).toBe(true);
    expect(second).toEqual({ created: false, run: first.run });
    expect(completed.finalized).toBe(true);
    expect(completed.run.status).toBe("complete");
    expect(completed.run.expectedSources).toBe(0);
    expect(completed.run.completedSources).toBe(0);
  });

  it.each([1, 2])(
    "derives %i completed source scan(s) without trusting caller counts",
    async (sourceCount) => {
      const created = [];
      for (let index = 0; index < sourceCount; index += 1) {
        created.push(await createActiveSource(`Durable Outcome ${sourceCount}-${index}`));
      }
      const { run } = await createScanRun(testDb, {
        idempotencyKey: `durable-outcomes-${sourceCount}`,
        runtime: "vercel",
        trigger: "manual",
        startedAt: noon,
        expectedSources: 0,
      });
      await leaseSources(testDb, {
        runtime: "vercel",
        scanRunId: run.id,
        limit: sourceCount,
        now: noon,
        leaseMs: 300_000,
      });
      for (const { source } of created) {
        await recordSourceScan(testDb, {
          scanRunId: run.id,
          sourceId: source.id,
          adapterType: source.adapterType,
          startedAt: noon,
          finishedAt: new Date(noon.getTime() + 1_000),
          durationMs: 1_000,
          observedCount: 0,
          complete: true,
          status: "healthy",
          diagnostics: [],
        });
      }

      const completed = await completeScanRun(
        testDb,
        withForgedTerminalCounts(
          { id: run.id, status: "complete", finishedAt: noon, summary: {} },
          { expectedSources: 0, completedSources: 0 },
        ),
      );

      expect(completed.run).toMatchObject({
        expectedSources: sourceCount,
        completedSources: sourceCount,
      });
    },
  );

  it("bounds durable completed scans by the persisted expected count", async () => {
    const first = await createActiveSource("Bounded Scan First");
    const second = await createActiveSource("Bounded Scan Second");
    const { run } = await createScanRun(testDb, {
      idempotencyKey: "bounded-durable-counts",
      runtime: "vercel",
      trigger: "manual",
      startedAt: noon,
      expectedSources: 1,
    });
    for (const { source } of [first, second]) {
      await recordSourceScan(testDb, {
        scanRunId: run.id,
        sourceId: source.id,
        adapterType: source.adapterType,
        startedAt: noon,
        finishedAt: new Date(noon.getTime() + 1_000),
        durationMs: 1_000,
        observedCount: 0,
        complete: true,
        status: "healthy",
        diagnostics: [],
      });
    }

    const completed = await completeScanRun(
      testDb,
      withForgedTerminalCounts(
        { id: run.id, status: "failed", finishedAt: noon, summary: {} },
        { expectedSources: 99, completedSources: 99 },
      ),
    );

    expect(completed.run).toMatchObject({ expectedSources: 1, completedSources: 1 });
  });

  it("records one source scan per run and throws completing an unknown run", async () => {
    const { source } = await createActiveSource();
    const { run } = await createScanRun(testDb, {
      idempotencyKey: "manual:one",
      runtime: "vercel",
      trigger: "manual",
      startedAt: noon,
      expectedSources: 1,
    });
    const input = {
      scanRunId: run.id,
      sourceId: source.id,
      adapterType: "static-html",
      startedAt: noon,
      finishedAt: new Date(noon.getTime() + 250),
      durationMs: 250,
      observedCount: 3,
      complete: true,
      status: "healthy" as const,
      diagnostics: [],
    };

    const first = await recordSourceScan(testDb, input);
    const second = await recordSourceScan(testDb, input);

    expect(second.id).toBe(first.id);
    await expect(
      completeScanRun(testDb, {
        id: randomUUID(),
        status: "failed",
        finishedAt: noon,
        summary: {},
      }),
    ).rejects.toThrow();
  });

  it("atomically finalizes one stale browser run and stages one deterministic immediate outbox", async () => {
    const { company, source } = await createActiveSource("Stale Browser", "github_actions");
    const startedAt = new Date(noon.getTime() - 21 * 60_000);
    const { run } = await createScanRun(testDb, {
      idempotencyKey: "browser:stale-with-jobs",
      runtime: "github_actions",
      trigger: "schedule",
      slot: "morning-scan",
      localDate: "2026-08-26",
      startedAt,
      expectedSources: 1,
    });
    const sourceScan = await recordSourceScan(testDb, {
      scanRunId: run.id,
      sourceId: source.id,
      adapterType: source.adapterType,
      startedAt,
      finishedAt: new Date(startedAt.getTime() + 1_000),
      durationMs: 1_000,
      observedCount: 2,
      complete: true,
      status: "healthy",
      diagnostics: [],
    });
    const insertedJobs = await testDb
      .insert(jobs)
      .values(
        ["b", "a"].map((suffix) => ({
          sourceId: source.id,
          companyId: company.id,
          sourceJobId: `job-${suffix}`,
          canonicalUrl: `https://example.com/jobs/${suffix}`,
          title: `Software Engineer ${suffix}`,
          titleFamily: "software_engineer",
          matchCategory: "apply_now" as const,
          remoteStatus: "unknown" as const,
          contentHash: `hash-${suffix}`,
        })),
      )
      .returning({ id: jobs.id });
    await testDb.insert(jobEvents).values(
      insertedJobs.map(({ id }) => ({
        scanRunId: run.id,
        sourceScanId: sourceScan.id,
        jobId: id,
        eventType: "discovered" as const,
        matchCategory: "apply_now" as const,
        createdAt: noon,
      })),
    );
    const peer = createPeerDatabase();
    try {
      const results = await Promise.all([
        finalizeStaleBrowserRun(testDb, { scanRunId: run.id, now: noon }),
        finalizeStaleBrowserRun(peer, { scanRunId: run.id, now: noon }),
      ]);
      const sortedIds = insertedJobs.map(({ id }) => id).sort();
      const digest = createHash("sha256").update(sortedIds.join(",")).digest("hex");

      expect(results.filter(({ finalized }) => finalized)).toHaveLength(1);
      expect(results.filter(({ finalized }) => !finalized)).toHaveLength(1);
      expect(await testDb.select().from(notificationOutbox)).toEqual([
        expect.objectContaining({
          type: "immediate",
          idempotencyKey: `immediate:${run.id}:${digest}`,
          payload: { scanRunId: run.id, jobIds: sortedIds },
          status: "pending",
        }),
      ]);
      const [storedRun] = await testDb.select().from(scanRuns).where(eq(scanRuns.id, run.id));
      expect(storedRun).toMatchObject({
        status: "partial",
        finishedAt: noon,
        expectedSources: 1,
        completedSources: 1,
      });
    } finally {
      await peer.close();
    }
  });

  it("discovers and atomically recovers a cancelled lightweight run exactly once", async () => {
    const { company, source } = await createActiveSource("Stale Lightweight", "vercel");
    const startedAt = new Date(noon.getTime() - 6 * 60_000);
    const { run } = await createScanRun(testDb, {
      idempotencyKey: "lightweight:stale-with-job",
      runtime: "vercel",
      trigger: "manual",
      slot: "manual",
      startedAt,
      expectedSources: 1,
    });
    await leaseSources(testDb, {
      runtime: "vercel",
      scanRunId: run.id,
      requestedSourceId: source.id,
      limit: 1,
      now: startedAt,
      leaseMs: 5 * 60_000,
    });
    const sourceScan = await recordSourceScan(testDb, {
      scanRunId: run.id,
      sourceId: source.id,
      adapterType: source.adapterType,
      startedAt,
      finishedAt: new Date(startedAt.getTime() + 1_000),
      durationMs: 1_000,
      observedCount: 1,
      complete: true,
      status: "healthy",
      diagnostics: [],
    });
    const [job] = await testDb
      .insert(jobs)
      .values({
        sourceId: source.id,
        companyId: company.id,
        sourceJobId: "stale-lightweight-job",
        canonicalUrl: "https://example.com/jobs/stale-lightweight-job",
        title: "Software Engineer",
        titleFamily: "software_engineer",
        matchCategory: "apply_now",
        remoteStatus: "unknown",
        contentHash: "stale-lightweight-job",
      })
      .returning({ id: jobs.id });
    if (!job) throw new Error("stale lightweight job missing");
    await testDb.insert(jobEvents).values({
      scanRunId: run.id,
      sourceScanId: sourceScan.id,
      jobId: job.id,
      eventType: "discovered",
      matchCategory: "apply_now",
      createdAt: noon,
    });

    expect(await listStaleScanRunIds(testDb, noon)).toEqual([run.id]);
    const peer = createPeerDatabase();
    try {
      const results = await Promise.all([
        finalizeStaleScanRun(testDb, { scanRunId: run.id, now: noon }),
        finalizeStaleScanRun(peer, { scanRunId: run.id, now: noon }),
      ]);

      expect(results.filter(({ finalized }) => finalized)).toHaveLength(1);
      expect(results.filter(({ finalized }) => !finalized)).toHaveLength(1);
      expect(await testDb.select().from(notificationOutbox)).toEqual([
        expect.objectContaining({
          type: "immediate",
          payload: { scanRunId: run.id, jobIds: [job.id] },
          status: "pending",
        }),
      ]);
      const [storedRun] = await testDb.select().from(scanRuns).where(eq(scanRuns.id, run.id));
      expect(storedRun).toMatchObject({
        status: "partial",
        finishedAt: noon,
        expectedSources: 1,
        completedSources: 1,
        summary: {
          sourcesSucceeded: 1,
          sourcesFailed: 0,
          newApplyNowJobIds: [job.id],
          newGoalJobIds: [],
          staleFinalized: true,
        },
      });
      expect(await testDb.select().from(sources).where(eq(sources.id, source.id))).toEqual([
        expect.objectContaining({ leaseOwner: null, leaseExpiresAt: null }),
      ]);

      const next = await createScanRun(testDb, {
        idempotencyKey: "lightweight:reclaim-after-stale",
        runtime: "vercel",
        trigger: "manual",
        slot: "manual",
        startedAt: noon,
        expectedSources: 0,
      });
      const reclaimed = await leaseSources(testDb, {
        runtime: "vercel",
        scanRunId: next.run.id,
        requestedSourceId: source.id,
        limit: 1,
        now: noon,
        leaseMs: 5 * 60_000,
      });
      expect(reclaimed.map(({ id }) => id)).toEqual([source.id]);
    } finally {
      await peer.close();
    }
  });

  it("uses runtime-specific stale cutoffs without finalizing a live lightweight lease", async () => {
    const lightweightFresh = await createScanRun(testDb, {
      idempotencyKey: "lightweight:not-yet-stale",
      runtime: "vercel",
      trigger: "schedule",
      startedAt: new Date(noon.getTime() - 4 * 60_000 + 1),
      expectedSources: 0,
    });
    const lightweightBoundary = await createScanRun(testDb, {
      idempotencyKey: "lightweight:at-stale-boundary",
      runtime: "vercel",
      trigger: "schedule",
      startedAt: new Date(noon.getTime() - 4 * 60_000),
      expectedSources: 0,
    });
    const browserFresh = await createScanRun(testDb, {
      idempotencyKey: "browser:not-yet-stale",
      runtime: "github_actions",
      trigger: "schedule",
      startedAt: new Date(noon.getTime() - 20 * 60_000 + 1),
      expectedSources: 0,
    });
    const { source } = await createActiveSource("Live stale-candidate lease", "vercel");
    const lightweightLive = await createScanRun(testDb, {
      idempotencyKey: "lightweight:stale-but-live-lease",
      runtime: "vercel",
      trigger: "schedule",
      startedAt: new Date(noon.getTime() - 5 * 60_000),
      expectedSources: 1,
    });
    await leaseSources(testDb, {
      runtime: "vercel",
      scanRunId: lightweightLive.run.id,
      requestedSourceId: source.id,
      limit: 1,
      now: new Date(noon.getTime() - 60_000),
      leaseMs: 2 * 60_000,
    });

    expect(await listStaleScanRunIds(testDb, noon)).toEqual([
      lightweightLive.run.id,
      lightweightBoundary.run.id,
    ]);
    await expect(
      finalizeStaleScanRun(testDb, { scanRunId: lightweightFresh.run.id, now: noon }),
    ).resolves.toMatchObject({ finalized: false });
    await expect(
      finalizeStaleScanRun(testDb, { scanRunId: browserFresh.run.id, now: noon }),
    ).resolves.toMatchObject({ finalized: false });
    await expect(
      finalizeStaleScanRun(testDb, { scanRunId: lightweightLive.run.id, now: noon }),
    ).resolves.toMatchObject({ finalized: false });
    await expect(
      finalizeStaleScanRun(testDb, { scanRunId: lightweightBoundary.run.id, now: noon }),
    ).resolves.toMatchObject({ finalized: true });
    expect(await testDb.select().from(sources).where(eq(sources.id, source.id))).toEqual([
      expect.objectContaining({
        leaseOwner: lightweightLive.run.id,
        leaseExpiresAt: new Date(noon.getTime() + 60_000),
      }),
    ]);
  });

  it("preserves the browser-only contract of the legacy stale-run entry points", async () => {
    const lightweight = await createScanRun(testDb, {
      idempotencyKey: "lightweight:legacy-browser-contract",
      runtime: "vercel",
      trigger: "manual",
      slot: "manual",
      startedAt: new Date(noon.getTime() - 21 * 60_000),
      expectedSources: 0,
    });

    await expect(listStaleBrowserRunIds(testDb, noon)).resolves.toEqual([]);
    await expect(
      finalizeStaleBrowserRun(testDb, { scanRunId: lightweight.run.id, now: noon }),
    ).resolves.toEqual({ finalized: false, outboxId: null, jobIds: [] });
    await expect(
      testDb.transaction((tx) =>
        finalizeStaleBrowserRunInTransaction(tx, {
          scanRunId: lightweight.run.id,
          now: noon,
        }),
      ),
    ).resolves.toEqual({ finalized: false, outboxId: null, jobIds: [] });
    expect(await testDb.select().from(scanRuns).where(eq(scanRuns.id, lightweight.run.id))).toEqual(
      [expect.objectContaining({ status: "running", finishedAt: null })],
    );
  });

  it("stores exact succeeded and failed counts for mixed stale browser outcomes", async () => {
    const complete = await createActiveSource("Stale complete", "github_actions");
    const incomplete = await createActiveSource("Stale incomplete", "github_actions");
    await createActiveSource("Stale missing", "github_actions");
    const startedAt = new Date(noon.getTime() - 21 * 60_000);
    const { run } = await createScanRun(testDb, {
      idempotencyKey: "browser:stale-mixed-outcomes",
      runtime: "github_actions",
      trigger: "schedule",
      startedAt,
      expectedSources: 3,
    });
    for (const [sourceId, isComplete] of [
      [complete.source.id, true],
      [incomplete.source.id, false],
    ] as const) {
      await recordSourceScan(testDb, {
        scanRunId: run.id,
        sourceId,
        adapterType: "playwright",
        startedAt,
        finishedAt: new Date(startedAt.getTime() + 1_000),
        durationMs: 1_000,
        observedCount: 1,
        complete: isComplete,
        status: isComplete ? "healthy" : "warning",
        diagnostics: [],
      });
    }

    await expect(
      finalizeStaleBrowserRun(testDb, { scanRunId: run.id, now: noon }),
    ).resolves.toMatchObject({ finalized: true });

    const [stored] = await testDb.select().from(scanRuns).where(eq(scanRuns.id, run.id));
    expect(stored).toMatchObject({
      status: "partial",
      expectedSources: 3,
      completedSources: 2,
      summary: {
        sourcesSucceeded: 1,
        sourcesFailed: 2,
        newApplyNowJobIds: [],
        staleFinalized: true,
      },
    });
  });

  it("rechecks workflow and source-lease expiry and finalizes without outbox when no matches exist", async () => {
    const liveWorkflow = await createScanRun(testDb, {
      idempotencyKey: "browser:workflow-live",
      runtime: "github_actions",
      trigger: "schedule",
      startedAt: new Date(noon.getTime() - 19 * 60_000),
      expectedSources: 0,
    });
    const activeLease = await createScanRun(testDb, {
      idempotencyKey: "browser:lease-live",
      runtime: "github_actions",
      trigger: "schedule",
      startedAt: new Date(noon.getTime() - 21 * 60_000),
      expectedSources: 1,
    });
    const { source } = await createActiveSource("Active Browser Lease", "github_actions");
    await leaseSources(testDb, {
      runtime: "github_actions",
      scanRunId: activeLease.run.id,
      requestedSourceId: source.id,
      limit: 1,
      now: noon,
      leaseMs: 60_000,
    });
    const noMatches = await createScanRun(testDb, {
      idempotencyKey: "browser:stale-empty",
      runtime: "github_actions",
      trigger: "schedule",
      startedAt: new Date(noon.getTime() - 21 * 60_000),
      expectedSources: 0,
    });

    await expect(
      finalizeStaleBrowserRun(testDb, { scanRunId: liveWorkflow.run.id, now: noon }),
    ).resolves.toEqual({ finalized: false, outboxId: null, jobIds: [] });
    await expect(
      finalizeStaleBrowserRun(testDb, { scanRunId: activeLease.run.id, now: noon }),
    ).resolves.toEqual({ finalized: false, outboxId: null, jobIds: [] });
    await expect(
      finalizeStaleBrowserRun(testDb, { scanRunId: noMatches.run.id, now: noon }),
    ).resolves.toEqual({ finalized: true, outboxId: null, jobIds: [] });
    expect(await testDb.select().from(notificationOutbox)).toHaveLength(0);
  });

  it("preserves normal completion when it holds the scan lock before stale finalization", async () => {
    const startedAt = new Date(noon.getTime() - 21 * 60_000);
    const { run } = await createScanRun(testDb, {
      idempotencyKey: "normal-completion-wins",
      runtime: "github_actions",
      trigger: "schedule",
      startedAt,
      expectedSources: 0,
    });
    const finalizer = createPeerDatabase();
    const observer = createPeerDatabase();
    let staleResult!: ReturnType<typeof finalizeStaleBrowserRun>;
    try {
      const normalResult = await testDb.transaction(async (tx) => {
        const completed = await completeScanRunInTransaction(tx, {
          id: run.id,
          status: "complete",
          finishedAt: noon,
          summary: { winner: "normal" },
        });
        staleResult = finalizeStaleBrowserRun(finalizer, { scanRunId: run.id, now: noon });
        await waitForBlockedScanQuery(observer);
        return completed;
      });

      expect(normalResult).toMatchObject({ finalized: true, run: { status: "complete" } });
      await expect(staleResult).resolves.toEqual({
        finalized: false,
        outboxId: null,
        jobIds: [],
      });
    } finally {
      await finalizer.close();
      await observer.close();
    }
  });

  it("preserves stale partial finalization when it holds the scan lock before normal completion", async () => {
    const startedAt = new Date(noon.getTime() - 21 * 60_000);
    const { run } = await createScanRun(testDb, {
      idempotencyKey: "stale-finalization-wins",
      runtime: "github_actions",
      trigger: "schedule",
      startedAt,
      expectedSources: 0,
    });
    const completer = createPeerDatabase();
    const observer = createPeerDatabase();
    let normalResult!: ReturnType<typeof completeScanRun>;
    try {
      await testDb.transaction(async (tx) => {
        await finalizeStaleBrowserRunInTransaction(tx, { scanRunId: run.id, now: noon });
        normalResult = completeScanRun(completer, {
          id: run.id,
          status: "complete",
          finishedAt: new Date(noon.getTime() + 1),
          summary: { winner: "normal" },
        });
        await waitForBlockedScanQuery(observer);
      });

      await expect(normalResult).resolves.toMatchObject({
        finalized: false,
        run: { status: "partial", summary: { staleFinalized: true } },
      });
      const [stored] = await testDb.select().from(scanRuns).where(eq(scanRuns.id, run.id));
      expect(stored).toMatchObject({ status: "partial", summary: { staleFinalized: true } });
    } finally {
      await completer.close();
      await observer.close();
    }
  });
});

describe("database constraints", () => {
  it("stores excluded jobs whose classifier has no title family", async () => {
    const { company, source } = await createActiveSource();

    const [stored] = await testDb
      .insert(jobs)
      .values({
        sourceId: source.id,
        companyId: company.id,
        canonicalUrl: "https://example.com/job/excluded",
        title: "Engineering Manager",
        titleFamily: null,
        matchCategory: "excluded",
        remoteStatus: "unknown",
        contentHash: "excluded-hash",
      })
      .returning();

    expect(stored?.titleFamily).toBeNull();
  });

  it("rejects negative and reversed job compensation ranges", async () => {
    const { company, source } = await createActiveSource();
    const base = {
      sourceId: source.id,
      companyId: company.id,
      canonicalUrl: "https://example.com/job/1",
      title: "Engineer",
      titleFamily: "software_engineer",
      matchCategory: "apply_now" as const,
      remoteStatus: "remote" as const,
      contentHash: "hash",
    };

    await expect(testDb.insert(jobs).values({ ...base, compensationMin: -1 })).rejects.toThrow();
    await expect(
      testDb.insert(jobs).values({ ...base, compensationMin: 2, compensationMax: 1 }),
    ).rejects.toThrow();
  });
});

describe("notification outbox", () => {
  it("enqueues idempotently and atomically claims eligible records", async () => {
    const input = {
      type: "immediate" as const,
      idempotencyKey: "immediate:job-1",
      payload: { jobId: "1" },
      now: noon,
    };
    const first = await enqueueOutbox(testDb, input);
    const second = await enqueueOutbox(testDb, input);

    const claimed = await claimOutbox(testDb, noon, 10);
    const claimedAgain = await claimOutbox(testDb, noon, 10);

    expect(second).toEqual({ created: false, id: first.id });
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.status).toBe("sending");
    expect(claimedAgain).toHaveLength(0);
  });

  it("atomically claims with two clients and reclaims an expired worker lock", async () => {
    await enqueueOutbox(testDb, {
      type: "immediate",
      idempotencyKey: "concurrent-claim",
      payload: {},
      now: noon,
    });
    const peer = createPeerDatabase();
    try {
      const concurrent = await Promise.all([
        claimOutbox(testDb, noon, 1),
        claimOutbox(peer, noon, 1),
      ]);
      expect(concurrent.flat()).toHaveLength(1);

      const reclaimed = await claimOutbox(peer, new Date(noon.getTime() + 300_001), 1);
      expect(reclaimed).toHaveLength(1);
      expect(reclaimed[0]?.status).toBe("sending");
    } finally {
      await peer.close();
    }
  });

  it("rejects a stale outcome after an expired claim is reclaimed and delivered", async () => {
    await enqueueOutbox(testDb, {
      type: "immediate",
      idempotencyKey: "stale-claim",
      payload: {},
      now: noon,
    });
    const [firstClaim] = await claimOutbox(testDb, noon, 1);
    const [secondClaim] = await claimOutbox(testDb, new Date(noon.getTime() + 300_001), 1);
    if (!firstClaim?.claimToken || !secondClaim?.claimToken) {
      throw new Error("expected fenced outbox claims");
    }

    await markOutboxDelivered(testDb, {
      id: secondClaim.id,
      claimToken: secondClaim.claimToken,
      deliveredAt: new Date(noon.getTime() + 300_002),
    });
    await expect(
      markOutboxFailed(testDb, {
        id: firstClaim.id,
        claimToken: firstClaim.claimToken,
        failedAt: new Date(noon.getTime() + 300_003),
        nextAttemptAt: new Date(noon.getTime() + 360_000),
        error: "stale worker",
        terminal: false,
      }),
    ).rejects.toThrow(firstClaim.id);

    const [stored] = await testDb
      .select()
      .from(notificationOutbox)
      .where(eq(notificationOutbox.id, firstClaim.id));
    expect(stored?.status).toBe("delivered");
  });

  it("uses a unique claim token when a failed claim is reclaimed with the same time", async () => {
    await enqueueOutbox(testDb, {
      type: "immediate",
      idempotencyKey: "same-time-reclaim",
      payload: {},
      now: noon,
    });
    const [firstClaim] = await claimOutbox(testDb, noon, 1);
    if (!firstClaim?.claimToken) throw new Error("expected first outbox claim");
    const firstToken = firstClaim.claimToken;

    await markOutboxFailed(testDb, {
      id: firstClaim.id,
      claimToken: firstToken,
      failedAt: noon,
      nextAttemptAt: noon,
      error: "retry",
      terminal: false,
    });
    const [secondClaim] = await claimOutbox(testDb, noon, 1);
    if (!secondClaim?.claimToken) throw new Error("expected second outbox claim");
    const secondToken = secondClaim.claimToken;

    expect(secondToken).not.toBe(firstToken);
    await expect(
      markOutboxDelivered(testDb, {
        id: firstClaim.id,
        claimToken: firstToken,
        deliveredAt: new Date(noon.getTime() + 1),
      }),
    ).rejects.toThrow(firstClaim.id);
    await markOutboxDelivered(testDb, {
      id: secondClaim.id,
      claimToken: secondToken,
      deliveredAt: new Date(noon.getTime() + 2),
    });

    const [stored] = await testDb
      .select()
      .from(notificationOutbox)
      .where(eq(notificationOutbox.id, firstClaim.id));
    expect(stored?.status).toBe("delivered");
  });

  it("fences materialization by claim token and never replaces an existing message", async () => {
    await enqueueOutbox(testDb, {
      type: "immediate",
      idempotencyKey: "materialized-claim",
      payload: { scanRunId: randomUUID(), jobIds: [] },
      now: noon,
    });
    const [firstClaim] = await claimOutbox(testDb, noon, 1);
    const [secondClaim] = await claimOutbox(testDb, new Date(noon.getTime() + 300_001), 1);
    if (!firstClaim?.claimToken || !secondClaim?.claimToken) {
      throw new Error("expected fenced materialization claims");
    }
    const firstMessage = {
      from: "Original <original@example.com>",
      to: "owner@example.com",
      subject: "Original",
      html: "<p>Original</p>",
      text: "Original",
      idempotencyKey: firstClaim.idempotencyKey,
    };
    const replacement = { ...firstMessage, subject: "Replacement" };

    await expect(
      materializeOutboxMessage(testDb, {
        id: firstClaim.id,
        claimToken: firstClaim.claimToken,
        message: replacement,
        materializedAt: new Date(noon.getTime() + 300_002),
      }),
    ).rejects.toThrow(firstClaim.id);
    await expect(
      materializeOutboxMessage(testDb, {
        id: secondClaim.id,
        claimToken: secondClaim.claimToken,
        message: firstMessage,
        materializedAt: new Date(noon.getTime() + 300_003),
      }),
    ).resolves.toMatchObject({ materializedMessage: firstMessage });
    await expect(
      materializeOutboxMessage(testDb, {
        id: secondClaim.id,
        claimToken: secondClaim.claimToken,
        message: replacement,
        materializedAt: new Date(noon.getTime() + 300_004),
      }),
    ).resolves.toMatchObject({ materializedMessage: firstMessage });

    expect(await testDb.select().from(notificationOutbox)).toMatchObject([
      { status: "sending", claimToken: secondClaim.claimToken, materializedMessage: firstMessage },
    ]);
  });

  it("renews an active send claim before a competing worker can reclaim it", async () => {
    await enqueueOutbox(testDb, {
      type: "digest",
      idempotencyKey: "renewal-first",
      payload: {},
      now: noon,
    });
    const [claim] = await claimOutbox(testDb, noon, 1);
    if (!claim?.claimToken) throw new Error("expected active outbox claim");
    const peer = createPeerDatabase();
    try {
      const renewedAt = new Date(noon.getTime() + 120_000);
      const renewed = await renewOutboxClaimForSend(testDb, {
        id: claim.id,
        claimToken: claim.claimToken,
        now: renewedAt,
      });

      expect(renewed).toMatchObject({
        status: "sending",
        claimToken: claim.claimToken,
        lockedUntil: new Date(renewedAt.getTime() + 300_000),
      });
      await expect(claimOutbox(peer, new Date(noon.getTime() + 300_001), 1)).resolves.toEqual([]);
      await expect(
        claimOutbox(peer, new Date(renewedAt.getTime() + 300_001), 1),
      ).resolves.toMatchObject([{ id: claim.id, status: "sending" }]);
    } finally {
      await peer.close();
    }
  });

  it("rejects renewal when a competing worker reclaims the row first", async () => {
    await enqueueOutbox(testDb, {
      type: "digest",
      idempotencyKey: "reclaim-first",
      payload: {},
      now: noon,
    });
    const [firstClaim] = await claimOutbox(testDb, noon, 1);
    if (!firstClaim?.claimToken) throw new Error("expected first outbox claim");
    const peer = createPeerDatabase();
    try {
      const reclaimedAt = new Date(noon.getTime() + 300_001);
      const [secondClaim] = await claimOutbox(peer, reclaimedAt, 1);
      if (!secondClaim?.claimToken) throw new Error("expected reclaimed outbox claim");

      await expect(
        renewOutboxClaimForSend(testDb, {
          id: firstClaim.id,
          claimToken: firstClaim.claimToken,
          now: new Date(reclaimedAt.getTime() + 1),
        }),
      ).rejects.toThrow(firstClaim.id);
      expect(await testDb.select().from(notificationOutbox)).toMatchObject([
        {
          status: "sending",
          claimToken: secondClaim.claimToken,
          lockedUntil: secondClaim.lockedUntil,
          attempts: 0,
        },
      ]);
    } finally {
      await peer.close();
    }
  });

  it("marks delivery and failure outcomes and throws for unknown outbox IDs", async () => {
    const delivered = await enqueueOutbox(testDb, {
      type: "digest",
      idempotencyKey: "digest:1",
      payload: {},
      now: noon,
    });
    const failed = await enqueueOutbox(testDb, {
      type: "digest",
      idempotencyKey: "digest:2",
      payload: {},
      now: noon,
    });
    const claims = await claimOutbox(testDb, noon, 10);
    const deliveredClaim = claims.find((row) => row.id === delivered.id);
    const failedClaim = claims.find((row) => row.id === failed.id);
    if (!deliveredClaim?.claimToken || !failedClaim?.claimToken) {
      throw new Error("expected fenced outbox claims");
    }

    await markOutboxDelivered(testDb, {
      id: delivered.id,
      claimToken: deliveredClaim.claimToken,
      deliveredAt: noon,
    });
    await markOutboxFailed(testDb, {
      id: failed.id,
      claimToken: failedClaim.claimToken,
      failedAt: noon,
      nextAttemptAt: new Date(noon.getTime() + 60_000),
      error: "temporary",
      terminal: false,
    });

    const rows = await testDb.select().from(notificationOutbox);
    expect(rows.find((row) => row.id === delivered.id)?.status).toBe("delivered");
    expect(rows.find((row) => row.id === failed.id)).toMatchObject({
      status: "pending",
      attempts: 1,
      lastError: "temporary",
    });
    await expect(
      markOutboxDelivered(testDb, {
        id: randomUUID(),
        claimToken: randomUUID(),
        deliveredAt: noon,
      }),
    ).rejects.toThrow();
  });

  it("retains one notification per outbox record", async () => {
    const outbox = await enqueueOutbox(testDb, {
      type: "immediate",
      idempotencyKey: "notification:1",
      payload: {},
      now: noon,
    });
    const values = {
      outboxId: outbox.id,
      jobIds: [],
      type: "immediate" as const,
      recipient: "jobs@example.com",
      status: "pending" as const,
    };

    await testDb.insert(notifications).values(values);
    await expect(testDb.insert(notifications).values(values)).rejects.toThrow();
  });
});
