import {
  archiveSource,
  createCompany,
  createSource,
  jobEvents,
  jobs,
  jobVersions,
  notificationOutbox,
  notifications,
  recordSourceScan,
  scanRuns,
  type CompanyKind,
  type Database,
} from "@job-monitor/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applyMigrations, testDb, truncateAll } from "../../../../../scripts/test-database";
import {
  DashboardValidationError,
  getDashboardJob,
  getScanRunDetail,
  listDashboardCompanies,
  listDashboardJobs,
  listNotifications,
  listScanRuns,
  parseHistorySearchParams,
  parseJobSearchParams,
  type JobFilters,
} from "./dashboard";

beforeAll(applyMigrations);
beforeEach(truncateAll);
afterAll(() => testDb.close());

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-");
}

async function seedCompanySource(name: string, kind: CompanyKind = "standard") {
  const company = await createCompany(testDb, {
    name,
    kind,
  });
  const source = await createSource(testDb, {
    companyId: company.id,
    name: `${name} engineering careers`,
    url: `https://careers.example.com/${slug(name)}/jobs`,
    detectedAdapterType: "static-html",
    detectedRuntime: "vercel",
    adapterType: "static-html",
    adapterConfig: {},
    runtime: "vercel",
    status: "healthy",
    active: true,
  });
  return { company, source };
}

async function seedJob(input: {
  sourceId: string;
  companyId: string;
  sequence: number;
  title?: string;
  titleFamily?: string | null;
  seniority?: string | null;
  matchCategory?: "apply_now" | "goal" | "excluded";
  matchReasons?: unknown[];
  locations?: unknown[];
  active?: boolean;
  firstSeenAt?: Date;
  lastSeenAt?: Date;
  inactiveAt?: Date | null;
  canonicalUrl?: string;
  descriptionHtml?: string;
  descriptionText?: string;
  minimumRequirements?: unknown[];
  preferredQualifications?: unknown[];
  qualificationConfidence?: "high" | "medium" | "low" | null;
}) {
  const at = input.firstSeenAt ?? new Date(Date.UTC(2026, 7, 1, 12, input.sequence, 0, 0));
  const [job] = await testDb
    .insert(jobs)
    .values({
      sourceId: input.sourceId,
      companyId: input.companyId,
      sourceJobId: `job-${input.sequence}`,
      canonicalUrl: input.canonicalUrl ?? `https://careers.example.com/jobs/${input.sequence}`,
      title: input.title ?? `Software Engineer ${input.sequence}`,
      titleFamily: input.titleFamily ?? "software-engineer",
      seniority: input.seniority ?? "mid",
      matchCategory: input.matchCategory ?? "apply_now",
      matchReasons: (input.matchReasons ?? ["included:software-engineer"]) as never,
      locations: (input.locations ?? [
        { label: "Denver, CO", city: "Denver", region: "CO", country: "US" },
      ]) as never,
      remoteStatus: "hybrid",
      compensationMin: 120_000,
      compensationMax: 150_000,
      compensationCurrency: "USD",
      compensationInterval: "year",
      compensationText: "$120,000–$150,000 per year",
      descriptionHtml: input.descriptionHtml ?? "<p>Build reliable software.</p>",
      descriptionText: input.descriptionText ?? "Build reliable software.",
      minimumRequirements: (input.minimumRequirements ?? ["TypeScript"]) as never,
      preferredQualifications: (input.preferredQualifications ?? ["PostgreSQL"]) as never,
      qualificationConfidence:
        input.qualificationConfidence === undefined ? "high" : input.qualificationConfidence,
      contentHash: `hash-${input.sequence}`,
      firstSeenAt: at,
      lastSeenAt: input.lastSeenAt ?? at,
      inactiveAt: input.inactiveAt ?? null,
      active: input.active ?? true,
      createdAt: at,
      updatedAt: input.lastSeenAt ?? at,
    })
    .returning();
  if (!job) throw new Error("job fixture was not inserted");
  return job;
}

async function seedRun(input: {
  sequence: number;
  runtime?: "vercel" | "github_actions";
  trigger?: "schedule" | "manual" | "stale_finalizer" | "live_smoke";
  status?: "running" | "complete" | "partial" | "failed";
  startedAt?: Date;
  finishedAt?: Date | null;
  expectedSources?: number;
  completedSources?: number;
  summary?: Record<string, unknown>;
}) {
  const startedAt = input.startedAt ?? new Date("2026-08-27T12:00:00.000Z");
  const status = input.status ?? "complete";
  const [run] = await testDb
    .insert(scanRuns)
    .values({
      idempotencyKey: `run-${input.sequence}`,
      runtime: input.runtime ?? "vercel",
      trigger: input.trigger ?? "schedule",
      slot: "morning-scan",
      localDate: "2026-08-27",
      status,
      startedAt,
      finishedAt:
        input.finishedAt === undefined
          ? status === "running"
            ? null
            : new Date(startedAt.getTime() + 60_000)
          : input.finishedAt,
      expectedSources: input.expectedSources ?? 1,
      completedSources: input.completedSources ?? (status === "running" ? 0 : 1),
      summary: input.summary ?? {},
    })
    .returning();
  if (!run) throw new Error("scan run fixture was not inserted");
  return run;
}

function expectValidation(promise: Promise<unknown>) {
  return expect(promise).rejects.toMatchObject({
    name: "DashboardValidationError",
    message: "Invalid dashboard request",
  });
}

describe("dashboard request validation", () => {
  it("turns Denver calendar dates into DST-correct inclusive-day bounds", () => {
    const spring = parseJobSearchParams({ from: "2026-03-08", to: "2026-03-08" });
    expect(spring.filters.firstSeenFrom).toEqual(new Date("2026-03-08T07:00:00.000Z"));
    expect(spring.filters.firstSeenTo).toEqual(new Date("2026-03-09T06:00:00.000Z"));

    const fall = parseJobSearchParams({ from: "2026-11-01", to: "2026-11-01" });
    expect(fall.filters.firstSeenFrom).toEqual(new Date("2026-11-01T06:00:00.000Z"));
    expect(fall.filters.firstSeenTo).toEqual(new Date("2026-11-02T07:00:00.000Z"));
  });

  it.each([
    [{ active: ["true", "false"] }, "duplicate values"],
    [{ companyKind: "enterprise" }, "unknown enum"],
    [{ seniority: "director" }, "unknown seniority"],
    [{ titleFamily: "engineering-manager" }, "unknown title family"],
    [{ from: "2026-02-30" }, "invalid date"],
    [{ from: "2026-08-28", to: "2026-08-27" }, "reversed range"],
    [{ unexpected: "value" }, "unknown key"],
    [{ query: "x".repeat(121) }, "oversized query"],
  ] as const)("rejects %s before a page can compose SQL (%s)", (input) => {
    expect(() => parseJobSearchParams(input)).toThrow(DashboardValidationError);
  });

  it("rejects malformed, duplicate, and unknown history parameters", () => {
    expect(() => parseHistorySearchParams("scans", { cursor: ["one", "two"] })).toThrow(
      DashboardValidationError,
    );
    expect(() => parseHistorySearchParams("notifications", { extra: "value" })).toThrow(
      DashboardValidationError,
    );
    expect(() => parseHistorySearchParams("scans", { cursor: "not base64url!" })).toThrow(
      DashboardValidationError,
    );
  });

  it("validates every exported query again before touching its database argument", async () => {
    const noDatabase = undefined as unknown as Database;
    const invalidFilters: JobFilters[] = [
      { companyKind: "enterprise" as never },
      { active: "true" as never },
      { titleFamily: "engineering-manager" },
      { seniority: "director" },
      { firstSeenFrom: new Date("invalid") },
      {
        firstSeenFrom: new Date("2026-08-28T00:00:00.000Z"),
        firstSeenTo: new Date("2026-08-27T00:00:00.000Z"),
      },
      { query: "x".repeat(121) },
      { query: "safe", unexpected: true } as never,
    ];
    for (const filters of invalidFilters) {
      await expectValidation(listDashboardJobs(noDatabase, filters));
    }
    await expectValidation(getDashboardJob(noDatabase, "not-a-uuid"));
    await expectValidation(getScanRunDetail(noDatabase, "not-a-uuid"));
    await expectValidation(listScanRuns(noDatabase, ""));
    await expectValidation(listScanRuns(noDatabase, null as never));
    await expectValidation(listScanRuns(noDatabase, "not base64!"));
    await expectValidation(listNotifications(noDatabase, ""));
    await expectValidation(listNotifications(noDatabase, 0 as never));
    await expectValidation(listNotifications(noDatabase, "x".repeat(600)));
  });
});

describe("dashboard job list", () => {
  it("searches literal text across job, company, source, and description and composes every filter with AND", async () => {
    const acme = await seedCompanySource("Acme Ops", "standard");
    const goal = await seedCompanySource("Beta Goal", "goal");
    const other = await seedCompanySource("Other Company");
    const selected = await seedJob({
      sourceId: acme.source.id,
      companyId: acme.company.id,
      sequence: 1,
      title: "Senior Software Engineer 100%_Remote\\Team",
      titleFamily: "software-engineer",
      seniority: "senior",
      firstSeenAt: new Date("2026-08-20T12:00:00.000Z"),
      descriptionText: "Own the Kubernetes platform.",
    });
    const goalJob = await seedJob({
      sourceId: goal.source.id,
      companyId: goal.company.id,
      sequence: 2,
      title: "Junior Frontend Developer",
      titleFamily: "frontend-developer",
      seniority: "junior",
      matchCategory: "goal",
      active: false,
      firstSeenAt: new Date("2026-08-21T12:00:00.000Z"),
      lastSeenAt: new Date("2026-08-22T12:00:00.000Z"),
      inactiveAt: new Date("2026-08-23T12:00:00.000Z"),
    });
    const otherJob = await seedJob({
      sourceId: other.source.id,
      companyId: other.company.id,
      sequence: 3,
      title: "Staff Backend Engineer",
      titleFamily: "backend-engineer",
      seniority: "staff",
      firstSeenAt: new Date("2026-08-22T12:00:00.000Z"),
    });

    for (const query of [
      "100%_Remote\\Team",
      "%",
      "_",
      "\\",
      "Acme Ops",
      "engineering careers",
      "Kubernetes",
    ]) {
      const result = await listDashboardJobs(testDb, { query });
      expect(
        result.items.map(({ id }) => id),
        query,
      ).toContain(selected.id);
    }
    expect((await listDashboardJobs(testDb, { query: "%" })).items).toHaveLength(1);
    expect((await listDashboardJobs(testDb, { query: "' OR 1=1 --" })).items).toHaveLength(0);

    const cases: Array<[JobFilters, string[]]> = [
      [{ companyId: acme.company.id }, [selected.id]],
      [{ companyKind: "goal" }, [goalJob.id]],
      [{ active: false }, [goalJob.id]],
      [{ titleFamily: "software-engineer" }, [selected.id]],
      [{ seniority: "senior" }, [selected.id]],
      [
        {
          firstSeenFrom: new Date("2026-08-20T00:00:00.000Z"),
          firstSeenTo: new Date("2026-08-21T00:00:00.000Z"),
        },
        [selected.id],
      ],
    ];
    for (const [filters, expectedIds] of cases) {
      const result = await listDashboardJobs(testDb, filters);
      expect(result.items.map(({ id }) => id)).toEqual(expectedIds);
    }
    expect(otherJob.id).not.toBe(selected.id);

    const composed = await listDashboardJobs(testDb, {
      query: "Kubernetes",
      companyId: acme.company.id,
      companyKind: "standard",
      active: true,
      titleFamily: "software-engineer",
      seniority: "senior",
      firstSeenFrom: new Date("2026-08-20T00:00:00.000Z"),
      firstSeenTo: new Date("2026-08-21T00:00:00.000Z"),
    });
    expect(composed.items.map(({ id }) => id)).toEqual([selected.id]);
    expect(composed.items[0]).toMatchObject({
      companyName: "Acme Ops",
      sourceName: "Acme Ops engineering careers",
      locations: ["Denver, CO"],
      matchCategory: "apply_now",
      matchReasons: ["included:software-engineer"],
      active: true,
    });
  });

  it("uses a stable 50-row descending first-seen/id cursor across ties and an intervening insert", async () => {
    const { company, source } = await seedCompanySource("Pagination");
    const tiedAt = new Date("2026-08-20T12:00:00.000Z");
    const originalIds: string[] = [];
    for (let sequence = 1; sequence <= 52; sequence += 1) {
      originalIds.push(
        (
          await seedJob({
            sourceId: source.id,
            companyId: company.id,
            sequence,
            firstSeenAt: tiedAt,
          })
        ).id,
      );
    }

    const first = await listDashboardJobs(testDb, {});
    expect(first.items).toHaveLength(50);
    expect(first.nextCursor).toEqual(expect.any(String));

    const inserted = await seedJob({
      sourceId: source.id,
      companyId: company.id,
      sequence: 99,
      firstSeenAt: new Date("2026-08-21T12:00:00.000Z"),
    });
    const second = await listDashboardJobs(testDb, { cursor: first.nextCursor! });
    expect(second.items).toHaveLength(2);
    expect(second.nextCursor).toBeNull();
    const combined = [...first.items, ...second.items].map(({ id }) => id);
    expect(new Set(combined)).toEqual(new Set(originalIds));
    expect(combined).not.toContain(inserted.id);
  });

  it("keeps archived company/source history queryable and available as company options", async () => {
    const { company, source } = await seedCompanySource("Archived history");
    const job = await seedJob({ sourceId: source.id, companyId: company.id, sequence: 1 });
    const archivedAt = new Date("2026-08-27T12:00:00.000Z");
    await archiveSource(testDb, source.id, archivedAt);
    await testDb.$client`
      update companies
      set archived_at = ${archivedAt.toISOString()}::timestamptz
      where id = ${company.id}::uuid
    `;

    expect((await listDashboardJobs(testDb, {})).items.map(({ id }) => id)).toEqual([job.id]);
    expect(await listDashboardCompanies(testDb)).toEqual([{ id: company.id, name: company.name }]);
    expect((await getDashboardJob(testDb, job.id))?.id).toBe(job.id);
  });
});

describe("dashboard job detail", () => {
  it("returns bounded safe fields with stably ordered versions and events plus scan context", async () => {
    const { company, source } = await seedCompanySource("History");
    const job = await seedJob({
      sourceId: source.id,
      companyId: company.id,
      sequence: 1,
      descriptionHtml:
        '<p>Safe</p><img src=x onerror="alert(1)"><script>alert(1)</script><a href="javascript:alert(1)">bad</a><a href="https://safe.example.com">safe link</a>',
    });
    const oldRun = await seedRun({ sequence: 1, startedAt: new Date("2026-08-25T12:00:00.000Z") });
    const newRun = await seedRun({ sequence: 2, startedAt: new Date("2026-08-26T12:00:00.000Z") });
    const oldScan = await recordSourceScan(testDb, {
      scanRunId: oldRun.id,
      sourceId: source.id,
      adapterType: "static-html",
      startedAt: oldRun.startedAt,
      finishedAt: oldRun.finishedAt!,
      durationMs: 60_000,
      observedCount: 1,
      complete: true,
      status: "healthy",
      diagnostics: [],
    });
    const newScan = await recordSourceScan(testDb, {
      scanRunId: newRun.id,
      sourceId: source.id,
      adapterType: "static-html",
      startedAt: newRun.startedAt,
      finishedAt: newRun.finishedAt!,
      durationMs: 60_000,
      observedCount: 1,
      complete: true,
      status: "healthy",
      diagnostics: [],
    });
    const [oldVersion, newVersion] = await testDb
      .insert(jobVersions)
      .values([
        {
          jobId: job.id,
          sourceScanId: oldScan.id,
          contentHash: "version-old",
          descriptionHtml: "<p>Old</p>",
          descriptionText: "Old",
          observedAt: new Date("2026-08-25T12:01:00.000Z"),
        },
        {
          jobId: job.id,
          sourceScanId: newScan.id,
          contentHash: "version-new",
          descriptionHtml: "<p>New</p>",
          descriptionText: "New",
          observedAt: new Date("2026-08-26T12:01:00.000Z"),
        },
      ])
      .returning();
    const [oldEvent, newEvent] = await testDb
      .insert(jobEvents)
      .values([
        {
          scanRunId: oldRun.id,
          sourceScanId: oldScan.id,
          jobId: job.id,
          eventType: "discovered",
          matchCategory: "apply_now",
          createdAt: new Date("2026-08-25T12:01:00.000Z"),
        },
        {
          scanRunId: newRun.id,
          sourceScanId: newScan.id,
          jobId: job.id,
          eventType: "updated",
          matchCategory: "apply_now",
          createdAt: new Date("2026-08-26T12:01:00.000Z"),
        },
      ])
      .returning();

    const detail = await getDashboardJob(testDb, job.id);

    expect(detail).toMatchObject({
      id: job.id,
      companyName: "History",
      applicationUrl: "https://careers.example.com/jobs/1",
      descriptionHtml: '<p>Safe</p><a>bad</a><a href="https://safe.example.com">safe link</a>',
    });
    expect(detail?.descriptionHtml).not.toMatch(/script|onerror|javascript:/i);
    expect(detail?.versions.map(({ id }) => id)).toEqual([newVersion!.id, oldVersion!.id]);
    expect(detail?.events.map(({ id }) => id)).toEqual([newEvent!.id, oldEvent!.id]);
    expect(detail?.versions[0]).toMatchObject({
      sourceScanId: newScan.id,
      scanRunId: newRun.id,
      scanStatus: "complete",
    });
    expect(detail?.events[0]).toMatchObject({
      scanRunId: newRun.id,
      sourceScanId: newScan.id,
      eventType: "updated",
    });
  });

  it("falls back safely for malformed historical JSON and unsafe application URLs", async () => {
    const { company, source } = await seedCompanySource("Malformed");
    const job = await seedJob({
      sourceId: source.id,
      companyId: company.id,
      sequence: 1,
      canonicalUrl: "http://unsafe.example.com/apply",
      locations: [{ unexpected: "secret" }],
      matchReasons: ["included:software-engineer", { unexpected: "secret" }],
      minimumRequirements: [{ unexpected: "secret" }],
      preferredQualifications: ["Useful", 42],
      qualificationConfidence: null,
    });

    const detail = await getDashboardJob(testDb, job.id);

    expect(detail).toMatchObject({
      applicationUrl: null,
      locations: [],
      matchReasons: ["included:software-engineer"],
      minimumRequirements: [],
      preferredQualifications: ["Useful"],
      qualificationConfidence: null,
    });
    expect(JSON.stringify(detail)).not.toContain("secret");
  });

  it("returns null for an unknown UUID", async () => {
    expect(await getDashboardJob(testDb, "00000000-0000-4000-8000-000000000099")).toBeNull();
  });
});

describe("scan history", () => {
  it("shows complete/incomplete outcomes, valid diagnostics, and a derived missing count", async () => {
    const complete = await seedCompanySource("Complete source");
    const incomplete = await seedCompanySource("Incomplete source");
    const run = await seedRun({
      sequence: 1,
      runtime: "github_actions",
      status: "partial",
      trigger: "manual",
      expectedSources: 3,
      completedSources: 2,
      summary: { sourcesSucceeded: 1, sourcesFailed: 2 },
    });
    await recordSourceScan(testDb, {
      scanRunId: run.id,
      sourceId: complete.source.id,
      adapterType: "playwright",
      startedAt: run.startedAt,
      finishedAt: new Date(run.startedAt.getTime() + 30_000),
      durationMs: 30_000,
      observedCount: 7,
      complete: true,
      status: "healthy",
      diagnostics: [
        { category: "qualification_parse_warning", message: "Review grouping.", retryable: false },
        { category: "not-valid", message: "Do not render.", retryable: false },
      ],
    });
    await recordSourceScan(testDb, {
      scanRunId: run.id,
      sourceId: incomplete.source.id,
      adapterType: "playwright",
      startedAt: run.startedAt,
      finishedAt: new Date(run.startedAt.getTime() + 45_000),
      durationMs: 45_000,
      observedCount: 2,
      complete: false,
      status: "warning",
      diagnostics: [
        { category: "pagination_incomplete", message: "Stopped after page 2.", retryable: true },
      ],
    });

    const list = await listScanRuns(testDb);
    expect(list.items[0]).toMatchObject({
      id: run.id,
      runtime: "github_actions",
      trigger: "manual",
      slot: "morning-scan",
      status: "partial",
      expectedSources: 3,
      completedSources: 2,
      sourcesSucceeded: 1,
      sourcesFailed: 2,
    });
    const detail = await getScanRunDetail(testDb, run.id);
    expect(detail?.outcomes).toHaveLength(2);
    expect(detail?.missingOutcomeCount).toBe(1);
    expect(detail?.outcomes[0]?.companyName).toBe("Complete source");
    expect(detail?.outcomes[0]?.diagnostics).toEqual([
      { category: "qualification_parse_warning", message: "Review grouping." },
    ]);
    expect(detail?.outcomes[1]?.diagnostics).toEqual([
      { category: "pagination_incomplete", message: "Stopped after page 2." },
    ]);
    expect(JSON.stringify(detail)).not.toContain("Do not render");
  });

  it("paginates tied started timestamps without duplicates after an intervening insert", async () => {
    const tiedAt = new Date("2026-08-20T12:00:00.000Z");
    const originalIds: string[] = [];
    for (let sequence = 1; sequence <= 52; sequence += 1) {
      originalIds.push(
        (await seedRun({ sequence, startedAt: tiedAt, expectedSources: 0, completedSources: 0 }))
          .id,
      );
    }
    const first = await listScanRuns(testDb);
    expect(first.items).toHaveLength(50);
    const inserted = await seedRun({
      sequence: 99,
      startedAt: new Date("2026-08-21T12:00:00.000Z"),
      expectedSources: 0,
      completedSources: 0,
    });
    const second = await listScanRuns(testDb, first.nextCursor!);
    const combined = [...first.items, ...second.items].map(({ id }) => id);
    expect(second.items).toHaveLength(2);
    expect(new Set(combined)).toEqual(new Set(originalIds));
    expect(combined).not.toContain(inserted.id);
  });

  it("rejects a cursor issued for a different history kind", async () => {
    const { company, source } = await seedCompanySource("Wrong cursor");
    for (let sequence = 1; sequence <= 51; sequence += 1) {
      await seedJob({ sourceId: source.id, companyId: company.id, sequence });
    }
    const jobsPage = await listDashboardJobs(testDb, {});
    await expectValidation(listScanRuns(testDb, jobsPage.nextCursor!));
  });
});

describe("notification history", () => {
  async function seedOutbox(input: {
    sequence: number;
    status: "pending" | "sending" | "delivered" | "failed";
    createdAt?: Date;
    attempts?: number;
    payload?: Record<string, unknown>;
    lastError?: string | null;
  }) {
    const createdAt = input.createdAt ?? new Date("2026-08-27T12:00:00.000Z");
    const [outbox] = await testDb
      .insert(notificationOutbox)
      .values({
        type: input.sequence % 2 === 0 ? "digest" : "immediate",
        idempotencyKey: `outbox-${input.sequence}`,
        payload: input.payload ?? {},
        status: input.status,
        attempts: input.attempts ?? 0,
        nextAttemptAt: new Date(createdAt.getTime() + 300_000),
        lockedUntil: input.status === "sending" ? new Date(createdAt.getTime() + 300_000) : null,
        claimToken: input.status === "sending" ? crypto.randomUUID() : null,
        lastError: input.lastError ?? null,
        createdAt,
        updatedAt: createdAt,
      })
      .returning();
    if (!outbox) throw new Error("outbox fixture was not inserted");
    return outbox;
  }

  it("uses outbox state and includes pending, delivered, and terminal-failed records without message bodies", async () => {
    const scanRunId = "00000000-0000-4000-8000-000000000010";
    const jobId = "00000000-0000-4000-8000-000000000011";
    const pending = await seedOutbox({
      sequence: 1,
      status: "pending",
      attempts: 1,
      payload: { scanRunId, jobIds: [jobId, "not-a-uuid"] },
    });
    const delivered = await seedOutbox({ sequence: 2, status: "delivered", attempts: 0 });
    await testDb.insert(notifications).values({
      outboxId: delivered.id,
      type: "digest",
      recipient: "owner@example.com",
      status: "delivered",
      resendMessageId: "resend-delivered",
      sentAt: new Date("2026-08-27T12:10:00.000Z"),
      createdAt: new Date("2026-08-27T12:10:00.000Z"),
    });
    const failed = await seedOutbox({
      sequence: 3,
      status: "failed",
      attempts: 4,
      lastError: `Terminal ${"x".repeat(1_000)}`,
    });
    await testDb.insert(notifications).values({
      outboxId: failed.id,
      type: "immediate",
      recipient: "owner@example.com",
      status: "failed",
      errorMessage: "Historical provider failure",
      createdAt: new Date("2026-08-27T12:15:00.000Z"),
    });

    const history = await listNotifications(testDb);
    const byId = new Map(history.items.map((item) => [item.id, item]));
    expect(byId.get(pending.id)).toMatchObject({
      status: "pending",
      attempts: 1,
      scanRunId,
      jobIds: [jobId],
      recipient: null,
      resendMessageId: null,
    });
    expect(byId.get(delivered.id)).toMatchObject({
      status: "delivered",
      recipient: "owner@example.com",
      resendMessageId: "resend-delivered",
    });
    expect(byId.get(failed.id)).toMatchObject({
      status: "failed",
      attempts: 4,
      recipient: "owner@example.com",
    });
    expect(byId.get(failed.id)?.error).toHaveLength(500);
    expect(JSON.stringify(history)).not.toMatch(/materializedMessage|<html|message body/i);
  });

  it("paginates tied creation timestamps without duplicates after an intervening insert", async () => {
    const tiedAt = new Date("2026-08-20T12:00:00.000Z");
    const originalIds: string[] = [];
    for (let sequence = 1; sequence <= 52; sequence += 1) {
      originalIds.push((await seedOutbox({ sequence, status: "pending", createdAt: tiedAt })).id);
    }
    const first = await listNotifications(testDb);
    expect(first.items).toHaveLength(50);
    const inserted = await seedOutbox({
      sequence: 99,
      status: "pending",
      createdAt: new Date("2026-08-21T12:00:00.000Z"),
    });
    const second = await listNotifications(testDb, first.nextCursor!);
    const combined = [...first.items, ...second.items].map(({ id }) => id);
    expect(second.items).toHaveLength(2);
    expect(new Set(combined)).toEqual(new Set(originalIds));
    expect(combined).not.toContain(inserted.id);
  });
});
