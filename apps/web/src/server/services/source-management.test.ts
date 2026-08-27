import type { DetectionResult } from "@job-monitor/adapters";
import {
  createCompany,
  createScanRun,
  createSource,
  findSourceWithCompanyById,
  recordSourceScan,
  sourceScans,
  updateSource,
} from "@job-monitor/db";
import type { ValidatedUrl } from "@job-monitor/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applyMigrations, testDb, truncateAll } from "../../../../../scripts/test-database";
import {
  applySourceOverride,
  pauseSourceById,
  resetSourceClassificationWithDependencies,
  scanSourceNowWithDependencies,
  updateSourceFromUrlWithDependencies,
  type SourceDetectionDependencies,
} from "./source-management";

const NOW = new Date("2026-08-27T15:00:00.000Z");

beforeAll(applyMigrations);
beforeEach(truncateAll);
afterAll(() => testDb.close());

function validated(value: string): ValidatedUrl {
  const url = new URL(value);
  return { url, hostname: url.hostname, addresses: ["8.8.8.8"] };
}

function detection(overrides: Partial<DetectionResult> = {}): DetectionResult {
  return {
    adapterType: "lever",
    runtime: "vercel",
    confidence: "high",
    adapterConfig: { site: "acme" },
    diagnostics: [],
    ...overrides,
  };
}

async function createFixture(overrides: Partial<Parameters<typeof createSource>[1]> = {}) {
  const company = await createCompany(testDb, { name: "Original company", kind: "standard" });
  const source = await createSource(testDb, {
    companyId: company.id,
    name: "Original careers",
    url: "https://example.com/original",
    detectedAdapterType: "static-html",
    detectedRuntime: "vercel",
    adapterType: "playwright",
    adapterConfig: { itemSelector: ".job", titleSelector: ".title", urlSelector: "a" },
    runtime: "github_actions",
    classificationDiagnostics: [
      { category: "markup_changed", message: "Initial detection.", retryable: false },
    ],
    adapterOverrideType: "playwright",
    runtimeOverride: "github_actions",
    ...overrides,
  });
  return { company, source };
}

async function addHistoricalScan(sourceId: string) {
  const { run } = await createScanRun(testDb, {
    idempotencyKey: `history:${sourceId}`,
    runtime: "vercel",
    trigger: "manual",
    slot: "manual",
    localDate: null,
    startedAt: new Date("2026-08-26T12:00:00.000Z"),
    expectedSources: 1,
  });
  return recordSourceScan(testDb, {
    scanRunId: run.id,
    sourceId,
    adapterType: "static-html",
    startedAt: new Date("2026-08-26T12:00:00.000Z"),
    finishedAt: new Date("2026-08-26T12:00:01.000Z"),
    durationMs: 1_000,
    observedCount: 3,
    complete: true,
    status: "healthy",
    diagnostics: [],
  });
}

function detectionDependencies(
  overrides: Partial<SourceDetectionDependencies> = {},
): SourceDetectionDependencies {
  return {
    db: testDb,
    validateUrl: async (url) => validated(url),
    detect: async () => detection(),
    ...overrides,
  };
}

describe("source editing and detection", () => {
  it("validates a changed URL, detects it, and atomically updates company plus effective classification", async () => {
    const { source } = await createFixture();
    const historical = await addHistoricalScan(source.id);
    const order: string[] = [];

    const updated = await updateSourceFromUrlWithDependencies(
      {
        sourceId: source.id,
        companyName: "Renamed company",
        companyKind: "goal",
        sourceName: "Renamed careers",
        url: "https://jobs.lever.co/acme",
      },
      detectionDependencies({
        validateUrl: async (url) => {
          order.push("validate");
          return validated(url);
        },
        detect: async () => {
          order.push("detect");
          return detection();
        },
      }),
    );

    expect(order).toEqual(["validate", "detect"]);
    expect(updated.company).toMatchObject({ name: "Renamed company", kind: "goal" });
    expect(updated).toMatchObject({
      name: "Renamed careers",
      url: "https://jobs.lever.co/acme",
      detectedAdapterType: "lever",
      detectedRuntime: "vercel",
      adapterType: "lever",
      runtime: "vercel",
      adapterConfig: { site: "acme" },
      adapterOverrideType: null,
      runtimeOverride: null,
      status: "healthy",
      active: true,
    });
    expect(await testDb.select().from(sourceScans)).toEqual([
      expect.objectContaining({ id: historical.id, adapterType: "static-html" }),
    ]);
  });

  it("rejects a private edit URL before detection and leaves durable rows unchanged", async () => {
    const { source } = await createFixture();
    const order: string[] = [];

    await expect(
      updateSourceFromUrlWithDependencies(
        {
          sourceId: source.id,
          companyName: "Must not persist",
          companyKind: "goal",
          sourceName: "Must not persist",
          url: "https://10.0.0.4/jobs",
        },
        detectionDependencies({
          validateUrl: async () => {
            order.push("validate");
            throw new Error("non-public address");
          },
          detect: async () => {
            order.push("detect");
            return detection();
          },
        }),
      ),
    ).rejects.toThrow("non-public address");

    expect(order).toEqual(["validate"]);
    expect(await findSourceWithCompanyById(testDb, source.id)).toMatchObject({
      name: "Original careers",
      url: "https://example.com/original",
      company: { name: "Original company", kind: "standard" },
    });
  });

  it("validates an unchanged URL but avoids an unnecessary new detection", async () => {
    const { source } = await createFixture();
    let detections = 0;

    const updated = await updateSourceFromUrlWithDependencies(
      {
        sourceId: source.id,
        companyName: "Original company",
        companyKind: "standard",
        sourceName: "New display name",
        url: "https://example.com/original",
      },
      detectionDependencies({
        detect: async () => {
          detections += 1;
          return detection();
        },
      }),
    );

    expect(detections).toBe(0);
    expect(updated).toMatchObject({
      name: "New display name",
      adapterType: "playwright",
      runtime: "github_actions",
      adapterOverrideType: "playwright",
      runtimeOverride: "github_actions",
    });
  });

  it("reruns safe detection on reset, clears overrides and leases, and preserves scan history", async () => {
    const { source } = await createFixture({
      status: "cost_blocked",
      active: false,
    });
    await updateSource(testDb, source.id, {
      consecutiveFailures: 4,
      consecutiveBudgetFailures: 2,
      leaseOwner: "stale-worker",
      leaseExpiresAt: new Date("2026-08-28T15:00:00.000Z"),
    });
    const historical = await addHistoricalScan(source.id);

    const reset = await resetSourceClassificationWithDependencies(
      source.id,
      detectionDependencies({
        detect: async () =>
          detection({
            adapterType: "playwright",
            runtime: "github_actions",
            confidence: "medium",
            adapterConfig: {
              itemSelector: ".job",
              titleSelector: ".title",
              urlSelector: "a.apply",
            },
            diagnostics: [
              { category: "markup_changed", message: "Fresh detection.", retryable: false },
            ],
          }),
      }),
    );

    expect(reset).toMatchObject({
      detectedAdapterType: "playwright",
      detectedRuntime: "github_actions",
      adapterType: "playwright",
      runtime: "github_actions",
      adapterOverrideType: null,
      runtimeOverride: null,
      status: "healthy",
      active: true,
      consecutiveFailures: 0,
      consecutiveBudgetFailures: 0,
      leaseOwner: null,
      leaseExpiresAt: null,
      classificationDiagnostics: [
        { category: "markup_changed", message: "Fresh detection.", retryable: false },
      ],
    });
    expect(await testDb.select().from(sourceScans)).toEqual([
      expect.objectContaining({ id: historical.id, adapterType: "static-html" }),
    ]);
  });
});

describe("source classification and lifecycle mutations", () => {
  it("stores explicit override fields separately without rewriting detected values or scan history", async () => {
    const { source } = await createFixture({
      adapterOverrideType: null,
      runtimeOverride: null,
      adapterType: "unsupported",
      runtime: "vercel",
      status: "unsupported",
      active: false,
    });
    const historical = await addHistoricalScan(source.id);

    const overridden = await applySourceOverride(testDb, {
      sourceId: source.id,
      adapterType: "greenhouse",
      runtime: "vercel",
      adapterConfig: { boardToken: "acme" },
    });

    expect(overridden).toMatchObject({
      detectedAdapterType: "static-html",
      detectedRuntime: "vercel",
      adapterType: "greenhouse",
      runtime: "vercel",
      adapterOverrideType: "greenhouse",
      runtimeOverride: "vercel",
      adapterConfig: { boardToken: "acme" },
      status: "healthy",
      active: true,
    });
    expect(await testDb.select().from(sourceScans)).toEqual([
      expect.objectContaining({ id: historical.id, adapterType: "static-html" }),
    ]);
  });

  it("pauses a source and clears every lease field", async () => {
    const { source } = await createFixture();
    await updateSource(testDb, source.id, {
      leaseOwner: "worker",
      leaseExpiresAt: new Date("2026-08-28T15:00:00.000Z"),
    });

    const paused = await pauseSourceById(testDb, source.id);

    expect(paused).toMatchObject({
      active: false,
      status: "paused",
      leaseOwner: null,
      leaseExpiresAt: null,
    });
  });
});

describe("manual lightweight source scan", () => {
  it("passes exactly one eligible Vercel source to Task 9 with manual trigger and slot", async () => {
    const { source } = await createFixture({
      adapterType: "static-html",
      runtime: "vercel",
      status: "warning",
      active: true,
    });
    const invocations: unknown[] = [];

    await scanSourceNowWithDependencies(source.id, {
      loadSource: (sourceId) => findSourceWithCompanyById(testDb, sourceId),
      now: () => NOW,
      runScan: async (input) => {
        invocations.push(input);
      },
    });

    expect(invocations).toEqual([
      {
        trigger: "manual",
        slot: "manual",
        requestedSourceId: source.id,
        now: NOW,
        deadlineMs: 240_000,
        concurrency: 1,
      },
    ]);
  });

  it.each([
    [
      "browser runtime",
      { runtime: "github_actions" as const, active: true, status: "healthy" as const },
    ],
    ["paused source", { runtime: "vercel" as const, active: false, status: "paused" as const }],
    [
      "cost-blocked source",
      { runtime: "vercel" as const, active: false, status: "cost_blocked" as const },
    ],
  ])("rejects a %s without invoking Task 9", async (_label, patch) => {
    const { source } = await createFixture(patch);
    let invoked = false;

    await expect(
      scanSourceNowWithDependencies(source.id, {
        loadSource: (sourceId) => findSourceWithCompanyById(testDb, sourceId),
        now: () => NOW,
        runScan: async () => {
          invoked = true;
        },
      }),
    ).rejects.toThrow("Source is not eligible for a lightweight scan");
    expect(invoked).toBe(false);
  });
});
