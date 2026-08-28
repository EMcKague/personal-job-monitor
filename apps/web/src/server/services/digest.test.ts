import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DetectionResult } from "@job-monitor/adapters";
import type { ValidatedUrl } from "@job-monitor/core";
import {
  archiveSource,
  createCompany,
  createScanRun,
  createSource,
  jobEvents,
  jobs,
  notificationOutbox,
  notifications,
  recordSourceScan,
} from "@job-monitor/db";
import { applyMigrations, testDb, truncateAll } from "../../../../../scripts/test-database";
import { buildAndQueueDigest } from "./digest";
import { createSourceFromUrlWithDependencies } from "./create-source";

const now = new Date("2026-08-27T00:10:00.000Z");
const previousDigestAt = new Date("2026-08-26T18:00:00.000Z");

beforeAll(applyMigrations);
beforeEach(async () => {
  await truncateAll();
  process.env.APP_URL = "https://monitor.example.com";
});
afterAll(() => testDb.close());

async function createEvent(input: {
  label: string;
  companyKind: "standard" | "goal";
  matchCategory: "apply_now" | "goal";
  eventType: "discovered" | "inactivated";
  createdAt: Date;
}) {
  const company = await createCompany(testDb, {
    name: `${input.label} Company`,
    kind: input.companyKind,
  });
  const source = await createSource(testDb, {
    companyId: company.id,
    name: `${input.label} source`,
    url: `https://jobs.example.com/${input.label}`,
    adapterType: "greenhouse",
    runtime: "vercel",
  });
  const { run } = await createScanRun(testDb, {
    idempotencyKey: `scan:${input.label}`,
    runtime: "vercel",
    trigger: "schedule",
    startedAt: input.createdAt,
    expectedSources: 1,
  });
  const sourceScan = await recordSourceScan(testDb, {
    scanRunId: run.id,
    sourceId: source.id,
    adapterType: "greenhouse",
    startedAt: input.createdAt,
    finishedAt: input.createdAt,
    durationMs: 0,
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
      sourceJobId: input.label,
      canonicalUrl: `https://jobs.example.com/${input.label}/apply`,
      title: `${input.label} Engineer`,
      matchCategory: input.matchCategory,
      remoteStatus: "remote",
      contentHash: `hash:${input.label}`,
      active: input.eventType !== "inactivated",
      inactiveAt: input.eventType === "inactivated" ? input.createdAt : null,
    })
    .returning({ id: jobs.id });
  if (!job) throw new Error("digest job fixture was not inserted");
  await testDb.insert(jobEvents).values({
    scanRunId: run.id,
    sourceScanId: sourceScan.id,
    jobId: job.id,
    eventType: input.eventType,
    matchCategory: input.matchCategory,
    createdAt: input.createdAt,
  });
  return job.id;
}

async function recordDigest(input: {
  key: string;
  cutoff: string | null;
  sentAt: Date;
  notificationStatus?: "delivered" | "failed";
  outboxType?: "digest" | "immediate";
  outboxStatus?: "delivered" | "failed";
}) {
  const [outbox] = await testDb
    .insert(notificationOutbox)
    .values({
      type: input.outboxType ?? "digest",
      idempotencyKey: input.key,
      payload:
        input.cutoff === null
          ? { window: { to: "not-an-iso-timestamp" } }
          : { window: { to: input.cutoff } },
      status: input.outboxStatus ?? "delivered",
      nextAttemptAt: input.sentAt,
      createdAt: input.sentAt,
      updatedAt: input.sentAt,
    })
    .returning({ id: notificationOutbox.id });
  if (!outbox) throw new Error("previous digest outbox was not inserted");
  await testDb.insert(notifications).values({
    outboxId: outbox.id,
    type: input.outboxType ?? "digest",
    recipient: "owner@example.com",
    status: input.notificationStatus ?? "delivered",
    resendMessageId: "email_previous",
    sentAt: input.sentAt,
    createdAt: input.sentAt,
  });
}

describe("buildAndQueueDigest", () => {
  it("starts after the previous successful digest and ends inclusively at now", async () => {
    await recordDigest({
      key: "digest:previous",
      cutoff: previousDigestAt.toISOString(),
      sentAt: new Date(previousDigestAt.getTime() + 60_000),
    });
    await createEvent({
      label: "boundary-old",
      companyKind: "standard",
      matchCategory: "apply_now",
      eventType: "discovered",
      createdAt: previousDigestAt,
    });
    const standardId = await createEvent({
      label: "standard",
      companyKind: "standard",
      matchCategory: "apply_now",
      eventType: "discovered",
      createdAt: new Date(previousDigestAt.getTime() + 1),
    });
    const goalId = await createEvent({
      label: "goal",
      companyKind: "goal",
      matchCategory: "goal",
      eventType: "discovered",
      createdAt: now,
    });
    const inactiveId = await createEvent({
      label: "inactive",
      companyKind: "standard",
      matchCategory: "apply_now",
      eventType: "inactivated",
      createdAt: new Date(now.getTime() - 1),
    });
    await createEvent({
      label: "future",
      companyKind: "goal",
      matchCategory: "goal",
      eventType: "discovered",
      createdAt: new Date(now.getTime() + 1),
    });

    const queued = await buildAndQueueDigest(testDb, { now });
    const row = (await testDb.select().from(notificationOutbox)).find(
      ({ id }) => id === queued.outboxId,
    );
    const payload = row?.payload as {
      window: { from: string; to: string; denverLocalDate: string };
      applyNowJobs: Array<{ id: string }>;
      goalJobs: Array<{ id: string }>;
      inactivatedJobs: Array<{ id: string }>;
    };

    expect(payload.window).toEqual({
      from: previousDigestAt.toISOString(),
      to: now.toISOString(),
      denverLocalDate: "2026-08-26",
    });
    expect(payload.applyNowJobs.map(({ id }) => id)).toEqual([standardId]);
    expect(payload.goalJobs.map(({ id }) => id)).toEqual([goalId]);
    expect(payload.inactivatedJobs.map(({ id }) => id)).toEqual([inactiveId]);
  });

  it("includes events after a delayed digest cutoff rather than skipping to its delivery time", async () => {
    const delayedDeliveryAt = new Date(previousDigestAt.getTime() + 60 * 60_000);
    await recordDigest({
      key: "digest:delayed",
      cutoff: previousDigestAt.toISOString(),
      sentAt: delayedDeliveryAt,
    });
    const gapId = await createEvent({
      label: "delayed-gap",
      companyKind: "goal",
      matchCategory: "goal",
      eventType: "discovered",
      createdAt: new Date(previousDigestAt.getTime() + 30 * 60_000),
    });

    const queued = await buildAndQueueDigest(testDb, { now });
    const row = (await testDb.select().from(notificationOutbox)).find(
      ({ id }) => id === queued.outboxId,
    );
    const payload = row?.payload as {
      window: { from: string };
      goalJobs: Array<{ id: string }>;
    };

    expect(payload.window.from).toBe(previousDigestAt.toISOString());
    expect(payload.goalJobs.map(({ id }) => id)).toContain(gapId);
  });

  it("uses the maximum delivered digest cutoff when delivery order differs", async () => {
    const olderCutoff = new Date(previousDigestAt.getTime() - 60 * 60_000);
    const newerCutoff = previousDigestAt;
    await recordDigest({
      key: "digest:newer-cutoff",
      cutoff: newerCutoff.toISOString(),
      sentAt: new Date(previousDigestAt.getTime() + 10 * 60_000),
    });
    await recordDigest({
      key: "digest:older-cutoff-delivered-later",
      cutoff: olderCutoff.toISOString(),
      sentAt: new Date(previousDigestAt.getTime() + 20 * 60_000),
    });

    const queued = await buildAndQueueDigest(testDb, { now });
    const row = (await testDb.select().from(notificationOutbox)).find(
      ({ id }) => id === queued.outboxId,
    );

    expect((row?.payload as { window: { from: string } }).window.from).toBe(
      newerCutoff.toISOString(),
    );
  });

  it("does not advance the watermark for malformed, non-digest, failed, or future cutoffs", async () => {
    await recordDigest({
      key: "digest:malformed-cutoff",
      cutoff: null,
      sentAt: previousDigestAt,
    });
    await recordDigest({
      key: "immediate:delivered-cutoff",
      cutoff: previousDigestAt.toISOString(),
      sentAt: previousDigestAt,
      outboxType: "immediate",
    });
    await recordDigest({
      key: "digest:failed-notification",
      cutoff: previousDigestAt.toISOString(),
      sentAt: previousDigestAt,
      notificationStatus: "failed",
      outboxStatus: "failed",
    });
    await recordDigest({
      key: "digest:future-cutoff",
      cutoff: new Date(now.getTime() + 1).toISOString(),
      sentAt: previousDigestAt,
    });

    const queued = await buildAndQueueDigest(testDb, { now });
    const row = (await testDb.select().from(notificationOutbox)).find(
      ({ id }) => id === queued.outboxId,
    );

    expect((row?.payload as { window: { from: string } }).window.from).toBe(
      new Date(now.getTime() - 86_400_000).toISOString(),
    );
  });

  it("uses a 24-hour first window and always queues one idempotent empty digest", async () => {
    const first = await buildAndQueueDigest(testDb, { now });
    const second = await buildAndQueueDigest(testDb, { now: new Date(now.getTime() + 60_000) });
    const rows = (await testDb.select().from(notificationOutbox)).filter(
      ({ type }) => type === "digest",
    );

    expect(second.outboxId).toBe(first.outboxId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      idempotencyKey: "digest:2026-08-26",
      payload: {
        generatedAt: now.toISOString(),
        window: {
          from: new Date(now.getTime() - 86_400_000).toISOString(),
          to: now.toISOString(),
          denverLocalDate: "2026-08-26",
        },
        applyNowJobs: [],
        goalJobs: [],
        inactivatedJobs: [],
      },
    });
  });

  it("captures all source health totals and concise diagnostics for active unhealthy sources", async () => {
    const statuses = [
      "healthy",
      "warning",
      "failing",
      "unsupported",
      "policy_blocked",
      "cost_blocked",
      "paused",
    ] as const;
    for (const [index, status] of statuses.entries()) {
      const company = await createCompany(testDb, { name: `Health ${status}`, kind: "standard" });
      await createSource(testDb, {
        companyId: company.id,
        name: `${status} source`,
        url: `https://health.example.com/${status}`,
        adapterType: "static-html",
        runtime: "vercel",
        status,
        classificationDiagnostics:
          status === "healthy"
            ? []
            : [{ category: "markup_changed", message: `diagnostic ${index}`, retryable: true }],
      });
    }
    const archivedCompany = await createCompany(testDb, { name: "Archived", kind: "standard" });
    const archived = await createSource(testDb, {
      companyId: archivedCompany.id,
      name: "archived failing source",
      url: "https://health.example.com/archived",
      adapterType: "static-html",
      runtime: "vercel",
      status: "failing",
    });
    await archiveSource(testDb, archived.id, now);

    const queued = await buildAndQueueDigest(testDb, { now });
    const row = (await testDb.select().from(notificationOutbox)).find(
      ({ id }) => id === queued.outboxId,
    );
    const payload = row?.payload as {
      sourceHealth: Record<string, number>;
      unhealthySources: Array<{
        company: string;
        source: string;
        status: string;
        diagnostics: string[];
        dashboardUrl: string;
      }>;
    };

    expect(payload.sourceHealth).toEqual({
      healthy: 1,
      warning: 1,
      failing: 1,
      unsupported: 1,
      policy_blocked: 1,
      cost_blocked: 1,
      paused: 1,
    });
    expect(payload.unhealthySources).toHaveLength(6);
    expect(payload.unhealthySources[0]).toMatchObject({
      diagnostics: [expect.stringMatching(/^diagnostic/)],
    });
    expect(
      payload.unhealthySources.every(({ dashboardUrl }) =>
        dashboardUrl.startsWith("https://monitor.example.com/sources/"),
      ),
    ).toBe(true);
  });

  it("includes realistically onboarded inactive unsupported sources but excludes archived sources", async () => {
    const classificationDiagnostics = [
      {
        category: "captcha_detected" as const,
        message: "Human verification is required.",
        retryable: false,
      },
    ];
    const detection: DetectionResult = {
      adapterType: "unsupported",
      runtime: "vercel",
      confidence: "high",
      adapterConfig: {},
      diagnostics: classificationDiagnostics,
    };
    const unsupported = await createSourceFromUrlWithDependencies(
      {
        companyName: "Unsupported Company",
        companyKind: "standard",
        sourceName: "Unsupported careers",
        url: "https://unsupported.example.com/jobs",
      },
      {
        db: testDb,
        validateUrl: async (value): Promise<ValidatedUrl> => {
          const url = new URL(value);
          return { url, hostname: url.hostname, addresses: ["8.8.8.8"] };
        },
        detect: async () => detection,
      },
    );
    expect(unsupported).toMatchObject({ active: false, status: "unsupported" });

    const archivedCompany = await createCompany(testDb, {
      name: "Archived unsupported control",
      kind: "standard",
    });
    const archived = await createSource(testDb, {
      companyId: archivedCompany.id,
      name: "archived failing source",
      url: "https://unsupported.example.com/archived",
      adapterType: "static-html",
      runtime: "vercel",
      status: "failing",
      active: false,
      classificationDiagnostics: [
        { category: "markup_changed", message: "must not appear", retryable: false },
      ],
    });
    await archiveSource(testDb, archived.id, now);

    const queued = await buildAndQueueDigest(testDb, { now });
    const row = (await testDb.select().from(notificationOutbox)).find(
      ({ id }) => id === queued.outboxId,
    );
    const payload = row?.payload as {
      sourceHealth: Record<string, number>;
      unhealthySources: Array<{
        company: string;
        source: string;
        status: string;
        diagnostics: string[];
      }>;
    };

    expect(payload.sourceHealth).toEqual({
      healthy: 0,
      warning: 0,
      failing: 0,
      unsupported: 1,
      policy_blocked: 0,
      cost_blocked: 0,
      paused: 0,
    });
    expect(payload.unhealthySources).toEqual([
      expect.objectContaining({
        company: "Unsupported Company",
        source: "Unsupported careers",
        status: "unsupported",
        diagnostics: ["Human verification is required."],
      }),
    ]);
  });

  it("falls back from empty latest-scan diagnostics while nonempty scan diagnostics still win", async () => {
    const company = await createCompany(testDb, { name: "Diagnostic Company", kind: "standard" });
    const fallback = await createSource(testDb, {
      companyId: company.id,
      name: "fallback source",
      url: "https://diagnostics.example.com/fallback",
      adapterType: "static-html",
      runtime: "vercel",
      status: "warning",
      classificationDiagnostics: [
        { category: "markup_changed", message: "x".repeat(300), retryable: false },
        { category: "markup_changed", message: "classification second", retryable: false },
        { category: "markup_changed", message: "classification third", retryable: false },
        { category: "markup_changed", message: "classification fourth", retryable: false },
      ],
    });
    const scanWins = await createSource(testDb, {
      companyId: company.id,
      name: "scan wins source",
      url: "https://diagnostics.example.com/scan-wins",
      adapterType: "static-html",
      runtime: "vercel",
      status: "warning",
      classificationDiagnostics: [
        { category: "markup_changed", message: "classification must not win", retryable: false },
      ],
    });
    const { run } = await createScanRun(testDb, {
      idempotencyKey: "diagnostic-fallback-run",
      runtime: "vercel",
      trigger: "manual",
      startedAt: previousDigestAt,
      expectedSources: 2,
    });
    await recordSourceScan(testDb, {
      scanRunId: run.id,
      sourceId: fallback.id,
      adapterType: "static-html",
      startedAt: previousDigestAt,
      finishedAt: previousDigestAt,
      durationMs: 0,
      observedCount: 0,
      complete: false,
      status: "warning",
      diagnostics: [],
    });
    await recordSourceScan(testDb, {
      scanRunId: run.id,
      sourceId: scanWins.id,
      adapterType: "static-html",
      startedAt: previousDigestAt,
      finishedAt: previousDigestAt,
      durationMs: 0,
      observedCount: 0,
      complete: false,
      status: "warning",
      diagnostics: [{ category: "network_timeout", message: "latest scan wins", retryable: true }],
    });

    const queued = await buildAndQueueDigest(testDb, { now });
    const row = (await testDb.select().from(notificationOutbox)).find(
      ({ id }) => id === queued.outboxId,
    );
    const unhealthySources = (
      row?.payload as {
        unhealthySources: Array<{ source: string; diagnostics: string[] }>;
      }
    ).unhealthySources;

    expect(
      unhealthySources.find(({ source }) => source === "fallback source")?.diagnostics,
    ).toEqual(["x".repeat(240), "classification second", "classification third"]);
    expect(
      unhealthySources.find(({ source }) => source === "scan wins source")?.diagnostics,
    ).toEqual(["latest scan wins"]);
  });
});
