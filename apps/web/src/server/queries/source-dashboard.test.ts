import {
  archiveSource,
  createCompany,
  createSource,
  jobEvents,
  jobs,
  notificationOutbox,
  notifications,
  recordSourceScan,
  scanRuns,
  updateSource,
  type SourceStatus,
} from "@job-monitor/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applyMigrations, testDb, truncateAll } from "../../../../../scripts/test-database";
import { loadOverviewDashboard, loadSourceDetail, loadSourceList } from "./source-dashboard";

const NOW = new Date("2026-08-27T18:00:00.000Z");

beforeAll(applyMigrations);
beforeEach(truncateAll);
afterAll(() => testDb.close());

async function insertCompanySource(
  name: string,
  status: SourceStatus,
  overrides: Partial<Parameters<typeof createSource>[1]> = {},
) {
  const company = await createCompany(testDb, {
    name,
    kind: overrides.companyId ? "goal" : "standard",
  });
  const source = await createSource(testDb, {
    companyId: company.id,
    name: `${name} careers`,
    url: `https://example.com/${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}/jobs`,
    detectedAdapterType: "static-html",
    detectedRuntime: "vercel",
    adapterType: "static-html",
    adapterConfig: {},
    runtime: "vercel",
    status,
    active: status !== "paused" && status !== "unsupported" && status !== "cost_blocked",
    ...overrides,
  });
  return { company, source };
}

async function insertRun(input: {
  key: string;
  runtime: "vercel" | "github_actions";
  status: "running" | "complete" | "partial" | "failed";
  startedAt: Date;
  finishedAt?: Date;
  summary?: Record<string, unknown>;
  expectedSources?: number;
  completedSources?: number;
}) {
  const [run] = await testDb
    .insert(scanRuns)
    .values({
      idempotencyKey: input.key,
      runtime: input.runtime,
      trigger: "manual",
      slot: "manual",
      startedAt: input.startedAt,
      status: input.status,
      finishedAt: input.finishedAt ?? null,
      expectedSources: input.expectedSources ?? 1,
      completedSources:
        input.completedSources ?? (input.status === "running" ? 0 : (input.expectedSources ?? 1)),
      summary: input.summary ?? {},
    })
    .returning();
  if (!run) throw new Error("scan fixture was not inserted");
  return run;
}

async function insertDiscovery(input: {
  sourceId: string;
  companyId: string;
  scanRunId: string;
  sourceScanId: string;
  category: "apply_now" | "goal";
  createdAt: Date;
  sequence: number;
}) {
  const [job] = await testDb
    .insert(jobs)
    .values({
      sourceId: input.sourceId,
      companyId: input.companyId,
      sourceJobId: `job-${input.sequence}`,
      canonicalUrl: `https://example.com/jobs/${input.sequence}`,
      title: `Software Engineer ${input.sequence}`,
      matchCategory: input.category,
      contentHash: `hash-${input.sequence}`,
      firstSeenAt: input.createdAt,
      lastSeenAt: input.createdAt,
      createdAt: input.createdAt,
      updatedAt: input.createdAt,
    })
    .returning();
  if (!job) throw new Error("job fixture was not inserted");
  await testDb.insert(jobEvents).values({
    scanRunId: input.scanRunId,
    sourceScanId: input.sourceScanId,
    jobId: job.id,
    eventType: "discovered",
    matchCategory: input.category,
    createdAt: input.createdAt,
  });
}

async function insertDeliveredDigest(input: { key: string; payload: unknown; sentAt: Date }) {
  const [outbox] = await testDb
    .insert(notificationOutbox)
    .values({
      type: "digest",
      idempotencyKey: input.key,
      payload: input.payload as Record<string, unknown>,
      status: "delivered",
      nextAttemptAt: input.sentAt,
      createdAt: input.sentAt,
      updatedAt: input.sentAt,
    })
    .returning({ id: notificationOutbox.id });
  if (!outbox) throw new Error("digest outbox fixture was not inserted");
  await testDb.insert(notifications).values({
    outboxId: outbox.id,
    type: "digest",
    recipient: "owner@example.com",
    status: "delivered",
    resendMessageId: `resend-${input.key}`,
    sentAt: input.sentAt,
    createdAt: input.sentAt,
  });
}

describe("overview dashboard query", () => {
  it("returns terminal scan summaries, digest-bounded discoveries, all health totals, and attention rows", async () => {
    const statuses: SourceStatus[] = [
      "healthy",
      "warning",
      "failing",
      "unsupported",
      "policy_blocked",
      "cost_blocked",
      "paused",
    ];
    const fixtures = [];
    for (const status of statuses) {
      fixtures.push(
        await insertCompanySource(`Company ${status}`, status, {
          classificationDiagnostics:
            status === "warning"
              ? [
                  {
                    category: "markup_changed",
                    message: "Classification needs review.",
                    retryable: false,
                  },
                ]
              : [],
        }),
      );
    }
    const archived = await insertCompanySource("Archived healthy", "healthy");
    await archiveSource(testDb, archived.source.id, NOW);

    await insertRun({
      key: "lightweight-old",
      runtime: "vercel",
      status: "failed",
      startedAt: new Date("2026-08-27T10:00:00.000Z"),
      finishedAt: new Date("2026-08-27T10:01:00.000Z"),
    });
    const lightweight = await insertRun({
      key: "lightweight-latest",
      runtime: "vercel",
      status: "complete",
      startedAt: new Date("2026-08-27T13:00:00.000Z"),
      finishedAt: new Date("2026-08-27T13:01:00.000Z"),
      summary: { sourcesSucceeded: 1, sourcesFailed: 0 },
    });
    await insertRun({
      key: "lightweight-running",
      runtime: "vercel",
      status: "running",
      startedAt: new Date("2026-08-27T17:00:00.000Z"),
    });
    const browser = await insertRun({
      key: "browser-latest",
      runtime: "github_actions",
      status: "partial",
      startedAt: new Date("2026-08-27T14:00:00.000Z"),
      finishedAt: new Date("2026-08-27T14:02:00.000Z"),
      summary: { sourcesSucceeded: 1, sourcesFailed: 1 },
    });

    const digestCutoff = new Date("2026-08-27T12:00:00.000Z");
    const [outbox] = await testDb
      .insert(notificationOutbox)
      .values({
        type: "digest",
        idempotencyKey: "digest:2026-08-27",
        payload: {
          window: {
            from: "2026-08-26T12:00:00.000Z",
            to: digestCutoff.toISOString(),
            denverLocalDate: "2026-08-27",
          },
        },
        status: "delivered",
        nextAttemptAt: digestCutoff,
        createdAt: digestCutoff,
        updatedAt: digestCutoff,
      })
      .returning();
    if (!outbox) throw new Error("outbox fixture was not inserted");
    const digestSentAt = new Date("2026-08-27T12:05:00.000Z");
    await testDb.insert(notifications).values({
      outboxId: outbox.id,
      type: "digest",
      recipient: "owner@example.com",
      status: "delivered",
      resendMessageId: "resend-digest",
      sentAt: digestSentAt,
      createdAt: digestSentAt,
    });

    const eventSource = fixtures[0]!;
    const eventScan = await recordSourceScan(testDb, {
      scanRunId: lightweight.id,
      sourceId: eventSource.source.id,
      adapterType: "static-html",
      startedAt: new Date("2026-08-27T13:00:00.000Z"),
      finishedAt: new Date("2026-08-27T13:01:00.000Z"),
      durationMs: 60_000,
      observedCount: 3,
      complete: true,
      status: "healthy",
      diagnostics: [],
    });
    await insertDiscovery({
      sourceId: eventSource.source.id,
      companyId: eventSource.company.id,
      scanRunId: lightweight.id,
      sourceScanId: eventScan.id,
      category: "apply_now",
      createdAt: new Date("2026-08-27T11:59:59.000Z"),
      sequence: 1,
    });
    await insertDiscovery({
      sourceId: eventSource.source.id,
      companyId: eventSource.company.id,
      scanRunId: lightweight.id,
      sourceScanId: eventScan.id,
      category: "apply_now",
      createdAt: new Date("2026-08-27T12:00:01.000Z"),
      sequence: 2,
    });
    await insertDiscovery({
      sourceId: eventSource.source.id,
      companyId: eventSource.company.id,
      scanRunId: lightweight.id,
      sourceScanId: eventScan.id,
      category: "goal",
      createdAt: new Date("2026-08-27T12:00:02.000Z"),
      sequence: 3,
    });

    const overview = await loadOverviewDashboard(testDb, NOW);

    expect(overview.lastLightweightScan).toMatchObject({
      id: lightweight.id,
      status: "complete",
      finishedAt: new Date("2026-08-27T13:01:00.000Z"),
      sourcesSucceeded: 1,
      sourcesFailed: 0,
    });
    expect(overview.lastBrowserScan).toMatchObject({
      id: browser.id,
      status: "partial",
      finishedAt: new Date("2026-08-27T14:02:00.000Z"),
    });
    expect(overview.lastDeliveredDigestAt).toEqual(digestSentAt);
    expect(overview.discoveryWindowStartedAt).toEqual(digestCutoff);
    expect(overview.newStandardJobs).toBe(1);
    expect(overview.newGoalJobs).toBe(1);
    expect(overview.healthTotals).toEqual({
      healthy: 1,
      warning: 1,
      failing: 1,
      unsupported: 1,
      policy_blocked: 1,
      cost_blocked: 1,
      paused: 1,
    });
    expect(overview.attentionSources).toHaveLength(6);
    expect(overview.attentionSources.find(({ status }) => status === "warning")).toMatchObject({
      diagnostics: [{ category: "markup_changed", message: "Classification needs review." }],
    });
  });

  it("falls back to the prior 24 hours when no delivered digest exists", async () => {
    const overview = await loadOverviewDashboard(testDb, NOW);
    expect(overview.discoveryWindowStartedAt).toEqual(new Date("2026-08-26T18:00:00.000Z"));
    expect(overview.discoveryWindowBasis).toBe("24-hour fallback");
    expect(overview.lastDeliveredDigestAt).toBeNull();
  });

  it("labels the 24-hour fallback when deliveries have no valid current cutoff", async () => {
    await insertDeliveredDigest({
      key: "digest:malformed-only",
      payload: { window: { to: "not-an-iso-timestamp" } },
      sentAt: new Date("2026-08-27T17:40:00.000Z"),
    });
    const latestDelivery = new Date("2026-08-27T17:50:00.000Z");
    await insertDeliveredDigest({
      key: "digest:future-only",
      payload: { window: { to: "2026-08-27T18:00:00.001Z" } },
      sentAt: latestDelivery,
    });

    const overview = await loadOverviewDashboard(testDb, NOW);

    expect(overview.lastDeliveredDigestAt).toEqual(latestDelivery);
    expect(overview.discoveryWindowStartedAt).toEqual(new Date("2026-08-26T18:00:00.000Z"));
    expect(overview.discoveryWindowBasis).toBe("24-hour fallback");
  });

  it("separates the latest delivery timestamp from the greatest valid delivered cutoff", async () => {
    const greatestCutoff = new Date("2026-08-27T16:00:00.000Z");
    await insertDeliveredDigest({
      key: "digest:greatest-cutoff",
      payload: { window: { to: greatestCutoff.toISOString() } },
      sentAt: new Date("2026-08-27T17:00:00.000Z"),
    });
    await insertDeliveredDigest({
      key: "digest:older-cutoff-delivered-later",
      payload: { window: { to: "2026-08-27T15:00:00.000Z" } },
      sentAt: new Date("2026-08-27T17:20:00.000Z"),
    });
    await insertDeliveredDigest({
      key: "digest:malformed-newest",
      payload: { window: { to: "not-an-iso-timestamp" } },
      sentAt: new Date("2026-08-27T17:40:00.000Z"),
    });
    const latestDelivery = new Date("2026-08-27T17:50:00.000Z");
    await insertDeliveredDigest({
      key: "digest:future-newest",
      payload: { window: { to: "2026-08-27T18:00:00.001Z" } },
      sentAt: latestDelivery,
    });

    const overview = await loadOverviewDashboard(testDb, NOW);

    expect(overview.discoveryWindowStartedAt).toEqual(greatestCutoff);
    expect(overview.discoveryWindowBasis).toBe("Digest cutoff");
    expect(overview.lastDeliveredDigestAt).toEqual(latestDelivery);
  });

  it("preserves an explicit zero-success scan summary", async () => {
    const { source } = await insertCompanySource("Explicit zero", "warning");
    const run = await insertRun({
      key: "lightweight-all-failed",
      runtime: "vercel",
      status: "failed",
      startedAt: new Date("2026-08-27T13:00:00.000Z"),
      finishedAt: new Date("2026-08-27T13:01:00.000Z"),
      summary: { sourcesSucceeded: 0, sourcesFailed: 1 },
    });
    await recordSourceScan(testDb, {
      scanRunId: run.id,
      sourceId: source.id,
      adapterType: "static-html",
      startedAt: run.startedAt,
      finishedAt: run.finishedAt!,
      durationMs: 60_000,
      observedCount: 1,
      complete: true,
      status: "healthy",
      diagnostics: [],
    });

    const overview = await loadOverviewDashboard(testDb, NOW);

    expect(overview.lastLightweightScan).toMatchObject({
      status: "failed",
      sourcesSucceeded: 0,
      sourcesFailed: 1,
    });
  });

  it("derives legacy terminal success from complete scans rather than completed rows", async () => {
    const complete = await insertCompanySource("Legacy complete", "healthy");
    const incomplete = await insertCompanySource("Legacy incomplete", "warning");
    await insertCompanySource("Legacy missing", "failing");
    const browser = await insertRun({
      key: "browser-legacy-mixed",
      runtime: "github_actions",
      status: "partial",
      startedAt: new Date("2026-08-27T14:00:00.000Z"),
      finishedAt: new Date("2026-08-27T14:02:00.000Z"),
      expectedSources: 3,
      completedSources: 2,
      summary: {},
    });
    for (const [sourceId, isComplete] of [
      [complete.source.id, true],
      [incomplete.source.id, false],
    ] as const) {
      await recordSourceScan(testDb, {
        scanRunId: browser.id,
        sourceId,
        adapterType: "playwright",
        startedAt: browser.startedAt,
        finishedAt: browser.finishedAt!,
        durationMs: 120_000,
        observedCount: 1,
        complete: isComplete,
        status: isComplete ? "healthy" : "warning",
        diagnostics: [],
      });
    }

    const overview = await loadOverviewDashboard(testDb, NOW);

    expect(overview.lastBrowserScan).toMatchObject({
      id: browser.id,
      sourcesSucceeded: 1,
      sourcesFailed: 2,
    });
  });

  it("ignores nonrunning scan rows that have not durably finished", async () => {
    const finished = await insertRun({
      key: "lightweight-durably-finished",
      runtime: "vercel",
      status: "complete",
      startedAt: new Date("2026-08-27T12:00:00.000Z"),
      finishedAt: new Date("2026-08-27T12:01:00.000Z"),
    });
    await insertRun({
      key: "lightweight-terminal-without-finish",
      runtime: "vercel",
      status: "failed",
      startedAt: new Date("2026-08-27T13:00:00.000Z"),
    });

    const overview = await loadOverviewDashboard(testDb, NOW);

    expect(overview.lastLightweightScan).toMatchObject({
      id: finished.id,
      status: "complete",
    });
  });
});

describe("bounded source read models", () => {
  it("returns one list row per nonarchived source with only its latest scan facts", async () => {
    const { source } = await insertCompanySource("Acme", "healthy", {
      lastAttemptedAt: new Date("2026-08-27T15:00:00.000Z"),
      lastSucceededAt: new Date("2026-08-27T15:00:02.000Z"),
      lastMatchAt: new Date("2026-08-27T15:00:03.000Z"),
    });
    const oldRun = await insertRun({
      key: "source-old",
      runtime: "vercel",
      status: "complete",
      startedAt: new Date("2026-08-26T15:00:00.000Z"),
      finishedAt: new Date("2026-08-26T15:00:05.000Z"),
    });
    const latestRun = await insertRun({
      key: "source-latest",
      runtime: "vercel",
      status: "complete",
      startedAt: new Date("2026-08-27T15:00:00.000Z"),
      finishedAt: new Date("2026-08-27T15:00:02.000Z"),
    });
    await recordSourceScan(testDb, {
      scanRunId: oldRun.id,
      sourceId: source.id,
      adapterType: "static-html",
      startedAt: oldRun.startedAt,
      finishedAt: oldRun.finishedAt!,
      durationMs: 5_000,
      observedCount: 99,
      complete: true,
      status: "healthy",
      diagnostics: [],
    });
    await recordSourceScan(testDb, {
      scanRunId: latestRun.id,
      sourceId: source.id,
      adapterType: "static-html",
      startedAt: latestRun.startedAt,
      finishedAt: latestRun.finishedAt!,
      durationMs: 2_000,
      observedCount: 7,
      complete: true,
      status: "healthy",
      diagnostics: [],
    });
    const archived = await insertCompanySource("Archived", "warning");
    await archiveSource(testDb, archived.source.id, NOW);

    const rows = await loadSourceList(testDb);

    expect(rows).toEqual([
      expect.objectContaining({
        id: source.id,
        companyName: "Acme",
        adapterType: "static-html",
        runtime: "vercel",
        latestDurationMs: 2_000,
        latestObservedCount: 7,
      }),
    ]);
  });

  it("returns a detail view with separate detected/effective classification and capped diagnostics", async () => {
    const diagnostics = [
      { category: "markup_changed", message: "First diagnostic.", retryable: false },
      { category: "http_error", message: "Second diagnostic.", retryable: true },
      { category: "unexpected_error", message: "Third diagnostic.", retryable: true },
      { category: "rate_limited", message: "Must be capped.", retryable: true },
      { secret: "must not render" },
    ];
    const { source } = await insertCompanySource("Detail", "warning", {
      detectedAdapterType: "static-html",
      detectedRuntime: "vercel",
      adapterType: "playwright",
      runtime: "github_actions",
      adapterOverrideType: "playwright",
      runtimeOverride: "github_actions",
      classificationDiagnostics: diagnostics,
    });
    await updateSource(testDb, source.id, { consecutiveFailures: 1 });

    const detail = await loadSourceDetail(testDb, source.id);

    expect(detail).toMatchObject({
      id: source.id,
      detectedAdapterType: "static-html",
      detectedRuntime: "vercel",
      detectionConfidence: "medium",
      adapterType: "playwright",
      runtime: "github_actions",
      adapterOverrideType: "playwright",
      runtimeOverride: "github_actions",
      consecutiveFailures: 1,
    });
    expect(detail?.classificationDiagnostics).toEqual([
      { category: "markup_changed", message: "First diagnostic." },
      { category: "http_error", message: "Second diagnostic." },
      { category: "unexpected_error", message: "Third diagnostic." },
    ]);
    expect(JSON.stringify(detail)).not.toContain("must not render");
  });

  it("does not invent confidence for an ambiguous policy-disallowed detection", async () => {
    const { source } = await insertCompanySource("Ambiguous policy", "unsupported", {
      detectedAdapterType: "unsupported",
      adapterType: "unsupported",
      classificationDiagnostics: [
        {
          category: "policy_disallowed",
          message: "The source did not pass policy checks.",
          retryable: false,
        },
      ],
    });

    const detail = await loadSourceDetail(testDb, source.id);

    expect(detail?.detectionConfidence).toBeNull();
  });

  it("returns null for an archived or unknown source detail", async () => {
    const { source } = await insertCompanySource("Archived detail", "healthy");
    await archiveSource(testDb, source.id, NOW);
    expect(await loadSourceDetail(testDb, source.id)).toBeNull();
    expect(await loadSourceDetail(testDb, "00000000-0000-4000-8000-000000000099")).toBeNull();
  });
});
