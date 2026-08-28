import type { IngestSummary, ScrapeResult, SourceConfig } from "@job-monitor/core";
import type { LightweightScanRunSummary } from "@job-monitor/db";
import { describe, expect, it, vi } from "vitest";
import { createAdapterRegistry } from "../adapter-registry";
import {
  RetryableScanError,
  runLightweightScan,
  type LeasedScanSource,
  type ScanPorts,
  type SourceScanRecord,
} from "./run-lightweight-scan";

const SOURCE_IDS = [
  "00000000-0000-4000-8000-000000000001",
  "00000000-0000-4000-8000-000000000002",
  "00000000-0000-4000-8000-000000000003",
  "00000000-0000-4000-8000-000000000004",
] as const;
const JOB_IDS = [
  "10000000-0000-4000-8000-000000000001",
  "10000000-0000-4000-8000-000000000002",
] as const;

function source(id: string, adapterType = "test"): LeasedScanSource {
  return {
    id,
    name: `Source ${id.at(-1)}`,
    url: `https://example.com/${id}`,
    adapterType,
    adapterConfig: {},
    status: "healthy",
    consecutiveFailures: 0,
    consecutiveBudgetFailures: 0,
  };
}

function result(sourceId: string, overrides: Partial<ScrapeResult> = {}): ScrapeResult {
  return {
    sourceId,
    adapterVersion: "test-v1",
    startedAt: "2026-08-26T12:10:00.000Z",
    finishedAt: "2026-08-26T12:10:01.000Z",
    complete: true,
    emptyResultConfirmed: true,
    jobs: [],
    diagnostics: [],
    ...overrides,
  };
}

function scrapedJob(id: string) {
  return {
    sourceJobId: id,
    canonicalUrl: `https://example.com/jobs/${id}`,
    title: `Software Engineer ${id}`,
    locations: [],
    remoteStatus: "unknown" as const,
    compensation: null,
    compensationText: null,
    descriptionHtml: "",
    descriptionText: "",
    sourcePostedAt: null,
    sourceUpdatedAt: null,
    sourceValidThrough: null,
  };
}

function ingestSummary(overrides: Partial<IngestSummary> = {}): IngestSummary {
  return {
    discovered: 0,
    updated: 0,
    inactivated: 0,
    reactivated: 0,
    newApplyNowJobIds: [],
    newGoalJobIds: [],
    ...overrides,
  };
}

type FakeOptions = {
  sources?: LeasedScanSource[];
  scrape?: (input: SourceConfig, context?: { signal?: AbortSignal }) => Promise<ScrapeResult>;
  ingest?: (input: Parameters<ScanPorts["ingestResult"]>[0]) => Promise<IngestSummary>;
  recordSourceScan?: ScanPorts["recordSourceScan"];
  updateSourceHealth?: ScanPorts["updateSourceHealth"];
  createRun?: ScanPorts["createRun"];
  leaseSources?: ScanPorts["leaseSources"];
  markSourceAttempted?: ScanPorts["markSourceAttempted"];
  completeRun?: (
    input: Parameters<ScanPorts["completeRun"]>[0],
  ) => Promise<LightweightScanRunSummary | void>;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
};

async function settlePromises(turns = 25): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
}

function fakePorts(options: FakeOptions = {}) {
  let currentMs = Date.parse("2026-08-26T12:10:00.000Z");
  let manualSequence = 0;
  const createdKeys = new Set<string>();
  const expectedSources = new Map<string, number>();
  const durableIngestSummaries: Array<{ scanRunId: string; summary: IngestSummary }> = [];
  const calls = {
    order: [] as string[],
    runKeys: [] as string[],
    leases: [] as Parameters<ScanPorts["leaseSources"]>[0][],
    attempts: [] as string[],
    ingested: [] as ScrapeResult[],
    scans: [] as SourceScanRecord[],
    health: [] as Parameters<ScanPorts["updateSourceHealth"]>[0][],
    releases: [] as string[],
    sleeps: [] as number[],
    completions: [] as Parameters<ScanPorts["completeRun"]>[0][],
  };
  const registry = createAdapterRegistry([
    {
      adapterType: "test",
      version: "test-v1",
      detect: async () => null,
      scrape: options.scrape ?? (async (input) => result(input.id)),
    },
  ]);
  const ports: ScanPorts = {
    adapters: registry,
    now: options.now ?? (() => new Date(currentMs)),
    random: () => 0.5,
    randomId: () => `manual-${++manualSequence}`,
    sleep:
      options.sleep ??
      (async (ms) => {
        calls.sleeps.push(ms);
        currentMs += ms;
      }),
    createRun:
      options.createRun ??
      (async (input) => {
        calls.order.push("create-run");
        calls.runKeys.push(input.idempotencyKey);
        const created = !createdKeys.has(input.idempotencyKey);
        createdKeys.add(input.idempotencyKey);
        return {
          created,
          scanRunId: "20000000-0000-4000-8000-000000000001",
          status: "running",
          startedAt: input.startedAt,
        };
      }),
    leaseSources: async (input) => {
      calls.order.push("lease-sources");
      calls.leases.push(input);
      const leased = options.leaseSources
        ? await options.leaseSources(input)
        : (() => {
            const available = options.sources ?? [source(SOURCE_IDS[0])];
            return input.requestedSourceId
              ? available.filter(({ id }) => id === input.requestedSourceId)
              : available.slice(0, input.limit);
          })();
      expectedSources.set(input.scanRunId, leased.length);
      return leased;
    },
    markSourceAttempted:
      options.markSourceAttempted ??
      (async ({ fence }) => {
        calls.attempts.push(fence.sourceId);
      }),
    ingestResult: async (input) => {
      const summary = options.ingest ? await options.ingest(input) : ingestSummary();
      durableIngestSummaries.push({ scanRunId: input.fence.scanRunId, summary });
      calls.ingested.push(input.result);
      calls.scans.push(input.sourceScan);
      return { summary, sourceHealthPersisted: false };
    },
    recordSourceScan:
      options.recordSourceScan ??
      (async (input) => {
        calls.scans.push(input.sourceScan);
      }),
    updateSourceHealth:
      options.updateSourceHealth ??
      (async (input) => {
        calls.health.push(input);
      }),
    releaseSourceLease: async ({ sourceId }) => {
      calls.releases.push(sourceId);
    },
    completeRun: async (input) => {
      calls.completions.push(input);
      const configured = await options.completeRun?.(input);
      if (configured) return configured;
      const sourcesSucceeded = Math.min(
        calls.scans.filter(({ scanRunId, complete }) => scanRunId === input.scanRunId && complete)
          .length,
        expectedSources.get(input.scanRunId) ?? 0,
      );
      const summaries = durableIngestSummaries
        .filter(({ scanRunId }) => scanRunId === input.scanRunId)
        .map(({ summary }) => summary);
      return {
        sourcesSucceeded,
        sourcesFailed: Math.max(0, (expectedSources.get(input.scanRunId) ?? 0) - sourcesSucceeded),
        newApplyNowJobIds: [
          ...new Set(summaries.flatMap(({ newApplyNowJobIds }) => newApplyNowJobIds)),
        ].sort(),
        newGoalJobIds: [...new Set(summaries.flatMap(({ newGoalJobIds }) => newGoalJobIds))].sort(),
      };
    },
  };
  return {
    ports,
    calls,
    advance(ms: number) {
      currentMs += ms;
    },
    current() {
      return new Date(currentMs);
    },
  };
}

const scheduledInput = (ports: ScanPorts) => ({
  trigger: "schedule" as const,
  slot: "morning-scan" as const,
  now: new Date("2026-08-26T12:10:00.000Z"),
  deadlineMs: 240_000,
  concurrency: 3,
  ports,
});

describe("runLightweightScan", () => {
  it("creates the run before leasing and executes one scheduled key only once", async () => {
    const fake = fakePorts();

    const first = await runLightweightScan(scheduledInput(fake.ports));
    const second = await runLightweightScan(scheduledInput(fake.ports));

    expect(first.skipped).toBe(false);
    expect(second).toMatchObject({
      scanRunId: "20000000-0000-4000-8000-000000000001",
      skipped: true,
    });
    expect(fake.calls.runKeys).toEqual(["morning-scan:2026-08-26", "morning-scan:2026-08-26"]);
    expect(fake.calls.order).toEqual(["create-run", "lease-sources", "create-run"]);
  });

  it("uses unique manual keys without consuming a scheduled key", async () => {
    const fake = fakePorts();

    await runLightweightScan({
      ...scheduledInput(fake.ports),
      trigger: "manual",
      slot: "manual",
    });
    await runLightweightScan({
      ...scheduledInput(fake.ports),
      trigger: "manual",
      slot: "manual",
    });
    await runLightweightScan(scheduledInput(fake.ports));

    expect(fake.calls.runKeys).toEqual([
      "manual:manual-1",
      "manual:manual-2",
      "morning-scan:2026-08-26",
    ]);
  });

  it("durably finalizes a stale duplicate scheduled run instead of leaving it running", async () => {
    const fake = fakePorts({
      createRun: async () => ({
        created: false,
        scanRunId: "20000000-0000-4000-8000-000000000001",
        status: "running",
        startedAt: new Date("2026-08-26T12:00:00.000Z"),
      }),
      completeRun: async () => ({
        sourcesSucceeded: 1,
        sourcesFailed: 2,
        newApplyNowJobIds: [JOB_IDS[0]],
        newGoalJobIds: [JOB_IDS[1]],
      }),
    });

    const summary = await runLightweightScan(scheduledInput(fake.ports));

    expect(summary).toEqual({
      scanRunId: "20000000-0000-4000-8000-000000000001",
      skipped: true,
      sourcesSucceeded: 1,
      sourcesFailed: 2,
      newApplyNowJobIds: [JOB_IDS[0]],
      newGoalJobIds: [JOB_IDS[1]],
    });
    expect(fake.calls.completions[0]).toMatchObject({
      scanRunId: "20000000-0000-4000-8000-000000000001",
    });
    expect(fake.calls.completions[0]).not.toHaveProperty("status");
    expect(fake.calls.completions[0]).not.toHaveProperty("summary");
    expect(fake.calls.completions[0]).not.toHaveProperty("expectedSources");
    expect(fake.calls.completions[0]).not.toHaveProperty("completedSources");
  });

  it("replays the authoritative durable summary for a terminal duplicate run", async () => {
    const fake = fakePorts({
      createRun: async () => ({
        created: false,
        scanRunId: "20000000-0000-4000-8000-000000000001",
        status: "partial",
        startedAt: new Date("2026-08-26T12:10:00.000Z"),
      }),
      completeRun: async () => ({
        sourcesSucceeded: 2,
        sourcesFailed: 1,
        newApplyNowJobIds: [JOB_IDS[0]],
        newGoalJobIds: [JOB_IDS[1]],
      }),
    });

    await expect(runLightweightScan(scheduledInput(fake.ports))).resolves.toEqual({
      scanRunId: "20000000-0000-4000-8000-000000000001",
      skipped: true,
      sourcesSucceeded: 2,
      sourcesFailed: 1,
      newApplyNowJobIds: [JOB_IDS[0]],
      newGoalJobIds: [JOB_IDS[1]],
    });
    expect(fake.calls.completions).toHaveLength(1);
    expect(fake.calls.leases).toHaveLength(0);
  });

  it("propagates durable finalization failure for a terminal duplicate run", async () => {
    const finalizationError = new Error("terminal replay persistence failed");
    const fake = fakePorts({
      createRun: async () => ({
        created: false,
        scanRunId: "20000000-0000-4000-8000-000000000001",
        status: "complete",
        startedAt: new Date("2026-08-26T12:10:00.000Z"),
      }),
      completeRun: async () => {
        throw finalizationError;
      },
    });

    await expect(runLightweightScan(scheduledInput(fake.ports))).rejects.toBe(finalizationError);
    expect(fake.calls.completions).toHaveLength(1);
    expect(fake.calls.leases).toHaveLength(0);
  });

  it("propagates durable finalization failure for a stale running duplicate", async () => {
    const finalizationError = new Error("stale replay persistence failed");
    const fake = fakePorts({
      createRun: async () => ({
        created: false,
        scanRunId: "20000000-0000-4000-8000-000000000001",
        status: "running",
        startedAt: new Date("2026-08-26T12:00:00.000Z"),
      }),
      completeRun: async () => {
        throw finalizationError;
      },
    });

    await expect(runLightweightScan(scheduledInput(fake.ports))).rejects.toBe(finalizationError);
    expect(fake.calls.completions).toHaveLength(1);
    expect(fake.calls.leases).toHaveLength(0);
  });

  it("terminally fails the created run and propagates a leasing error", async () => {
    const fake = fakePorts({
      leaseSources: async () => {
        throw new Error("lease query failed");
      },
    });

    await expect(runLightweightScan(scheduledInput(fake.ports))).rejects.toThrow(
      "lease query failed",
    );
    expect(fake.calls.completions).toHaveLength(1);
    expect(fake.calls.completions[0]).not.toHaveProperty("status");
    expect(fake.calls.completions[0]).not.toHaveProperty("summary");
    expect(fake.calls.completions[0]).not.toHaveProperty("expectedSources");
    expect(fake.calls.completions[0]).not.toHaveProperty("completedSources");
  });

  it("terminally fails the created run when an unexpected queued callback error escapes", async () => {
    const fake = fakePorts({
      now: () => {
        throw new Error("clock failed");
      },
    });

    await expect(runLightweightScan(scheduledInput(fake.ports))).rejects.toThrow("clock failed");
    expect(fake.calls.scans).toHaveLength(1);
    expect(fake.calls.health).toHaveLength(1);
    expect(fake.calls.releases).toEqual([SOURCE_IDS[0]]);
    expect(fake.calls.completions).toHaveLength(1);
    expect(fake.calls.completions[0]).not.toHaveProperty("status");
    expect(fake.calls.completions[0]).not.toHaveProperty("summary");
    expect(fake.calls.completions[0]).not.toHaveProperty("expectedSources");
    expect(fake.calls.completions[0]).not.toHaveProperty("completedSources");
  });

  it("passes requestedSourceId into leasing so the port leases and runs only that source", async () => {
    const fake = fakePorts({ sources: SOURCE_IDS.slice(0, 2).map((id) => source(id)) });

    await runLightweightScan({
      ...scheduledInput(fake.ports),
      trigger: "manual",
      slot: "manual",
      requestedSourceId: SOURCE_IDS[1],
    });

    expect(fake.calls.leases[0]?.requestedSourceId).toBe(SOURCE_IDS[1]);
    expect(fake.calls.leases[0]?.limit).toBe(100);
    expect(fake.calls.attempts).toEqual([SOURCE_IDS[1]]);
    expect(fake.calls.releases).toEqual([SOURCE_IDS[1]]);
    expect(fake.calls.completions[0]).not.toHaveProperty("expectedSources");
    expect(fake.calls.completions[0]).not.toHaveProperty("completedSources");
  });

  it("completes without caller-authored counts when nothing is leased", async () => {
    const fake = fakePorts({ sources: [] });

    const summary = await runLightweightScan(scheduledInput(fake.ports));

    expect(summary).toMatchObject({ sourcesSucceeded: 0, sourcesFailed: 0 });
    expect(fake.calls.completions[0]).not.toHaveProperty("expectedSources");
    expect(fake.calls.completions[0]).not.toHaveProperty("completedSources");
  });

  it("retries durable finalization without submitting caller-authored terminal data", async () => {
    let completionAttempts = 0;
    const fake = fakePorts({
      sources: SOURCE_IDS.slice(0, 2).map((id) => source(id)),
      completeRun: async () => {
        completionAttempts += 1;
        if (completionAttempts === 1) throw new Error("completion persistence failed");
      },
    });

    await expect(runLightweightScan(scheduledInput(fake.ports))).rejects.toThrow(
      "completion persistence failed",
    );

    expect(fake.calls.scans).toHaveLength(2);
    expect(fake.calls.completions).toHaveLength(2);
    for (const completion of fake.calls.completions) {
      expect(completion).not.toHaveProperty("status");
      expect(completion).not.toHaveProperty("summary");
      expect(completion).not.toHaveProperty("expectedSources");
      expect(completion).not.toHaveProperty("completedSources");
    }
  });

  it("caps adapter concurrency at three even when the caller asks for more", async () => {
    let active = 0;
    let maximum = 0;
    const releases: Array<() => void> = [];
    const fake = fakePorts({
      sources: SOURCE_IDS.map((id) => source(id)),
      scrape: async (input) => {
        active += 1;
        maximum = Math.max(maximum, active);
        await new Promise<void>((resolve) => releases.push(resolve));
        active -= 1;
        return result(input.id);
      },
    });

    const running = runLightweightScan({ ...scheduledInput(fake.ports), concurrency: 99 });
    await vi.waitFor(() => expect(releases).toHaveLength(3));
    releases.shift()?.();
    await vi.waitFor(() => expect(releases).toHaveLength(3));
    for (const release of releases) release();
    await running;

    expect(maximum).toBe(3);
  });

  it.each([
    ["concurrency", 0],
    ["concurrency", 1.5],
    ["deadlineMs", 0],
    ["deadlineMs", Number.NaN],
  ] as const)("rejects invalid positive %s values", async (field, value) => {
    const fake = fakePorts();
    await expect(
      runLightweightScan({ ...scheduledInput(fake.ports), [field]: value }),
    ).rejects.toThrow(field);
    expect(fake.calls.order).toEqual([]);
  });

  it("checks the clock in queued callbacks and terminally records work not started at the hard deadline", async () => {
    let adapterCalls = 0;
    const fake = fakePorts({
      sources: SOURCE_IDS.map((id) => source(id)),
      scrape: async (input) => {
        adapterCalls += 1;
        fake.advance(240_000);
        return result(input.id);
      },
    });

    const summary = await runLightweightScan({
      ...scheduledInput(fake.ports),
      deadlineMs: 999_999,
      concurrency: 1,
    });

    expect(adapterCalls).toBe(1);
    expect(summary).toMatchObject({ sourcesSucceeded: 1, sourcesFailed: 3 });
    expect(fake.calls.scans).toHaveLength(4);
    expect(
      fake.calls.scans
        .slice(1)
        .every((scan) => scan.diagnostics[0]?.category === "time_budget_exceeded"),
    ).toBe(true);
    expect(fake.calls.releases).toEqual(SOURCE_IDS);
    expect(
      fake.calls.health
        .slice(1)
        .every(
          ({ health }) =>
            health.status === "healthy" &&
            health.consecutiveFailures === 0 &&
            health.consecutiveBudgetFailures === 0,
        ),
    ).toBe(true);
  });

  it("aborts a hanging adapter at the work deadline and durably finalizes inside the reserved tail", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-26T12:10:00.000Z"));
    let attempts = 0;
    let adapterSignal: AbortSignal | undefined;
    let releaseAdapter: ((value: ScrapeResult) => void) | undefined;
    const blockedAdapter = new Promise<ScrapeResult>((resolve) => {
      releaseAdapter = resolve;
    });
    const fake = fakePorts({
      now: () => new Date(Date.now()),
      scrape: async (_input, context) => {
        attempts += 1;
        adapterSignal = context?.signal;
        return blockedAdapter;
      },
    });

    try {
      const running = runLightweightScan(scheduledInput(fake.ports));
      await settlePromises();
      expect(attempts).toBe(1);

      await vi.advanceTimersByTimeAsync(210_000);
      await settlePromises();
      const abortedBeforeAdapterRelease = adapterSignal?.aborted ?? false;
      releaseAdapter?.(result(SOURCE_IDS[0]));
      const summary = await running;

      expect(abortedBeforeAdapterRelease).toBe(true);
      expect(attempts).toBe(1);
      expect(fake.calls.scans[0]?.diagnostics[0]).toMatchObject({
        category: "time_budget_exceeded",
        retryable: false,
      });
      expect(fake.calls.health[0]?.health).toEqual({
        status: "healthy",
        consecutiveFailures: 0,
        consecutiveBudgetFailures: 0,
      });
      expect(fake.calls.releases).toEqual([SOURCE_IDS[0]]);
      expect(fake.calls.completions).toHaveLength(1);
      expect(fake.calls.completions[0]?.finishedAt.getTime()).toBeLessThanOrEqual(
        Date.parse("2026-08-26T12:14:00.000Z"),
      );
      expect(summary).toMatchObject({ sourcesSucceeded: 0, sourcesFailed: 1 });
    } finally {
      releaseAdapter?.(result(SOURCE_IDS[0]));
      vi.useRealTimers();
    }
  });

  it("bounds a hanging failure-persistence tail at the total service deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-26T12:10:00.000Z"));
    let state: "pending" | "resolved" | "rejected" = "pending";
    const fake = fakePorts({
      now: () => new Date(Date.now()),
      scrape: async (_input, context) => {
        await new Promise<void>((resolve) =>
          context?.signal?.addEventListener("abort", () => resolve()),
        );
        return result(SOURCE_IDS[0]);
      },
      recordSourceScan: async () => await new Promise<void>(() => undefined),
    });

    try {
      void runLightweightScan({ ...scheduledInput(fake.ports), deadlineMs: 400 }).then(
        () => {
          state = "resolved";
        },
        () => {
          state = "rejected";
        },
      );
      await settlePromises();

      await vi.advanceTimersByTimeAsync(400);
      await settlePromises();

      expect(state).toBe("rejected");
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds a hanging durable completion at the total service deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-26T12:10:00.000Z"));
    let state: "pending" | "resolved" | "rejected" = "pending";
    const fake = fakePorts({
      now: () => new Date(Date.now()),
      completeRun: async () => await new Promise<LightweightScanRunSummary>(() => undefined),
    });

    try {
      void runLightweightScan({ ...scheduledInput(fake.ports), deadlineMs: 400 }).then(
        () => {
          state = "resolved";
        },
        () => {
          state = "rejected";
        },
      );
      await settlePromises();

      await vi.advanceTimersByTimeAsync(400);
      await settlePromises();

      expect(state).toBe("rejected");
    } finally {
      vi.useRealTimers();
    }
  });

  it("propagates caller cancellation to in-flight adapter work while preserving terminal cleanup", async () => {
    let attempts = 0;
    let adapterSignal: AbortSignal | undefined;
    let releaseAdapter: ((value: ScrapeResult) => void) | undefined;
    const blockedAdapter = new Promise<ScrapeResult>((resolve) => {
      releaseAdapter = resolve;
    });
    const caller = new AbortController();
    const fake = fakePorts({
      scrape: async (_input, context) => {
        attempts += 1;
        adapterSignal = context?.signal;
        return blockedAdapter;
      },
    });

    const running = runLightweightScan({
      ...scheduledInput(fake.ports),
      signal: caller.signal,
    } as Parameters<typeof runLightweightScan>[0] & { signal: AbortSignal });
    await settlePromises();
    expect(attempts).toBe(1);

    caller.abort(new DOMException("request cancelled", "AbortError"));
    await settlePromises();
    const abortedBeforeAdapterRelease = adapterSignal?.aborted ?? false;
    releaseAdapter?.(result(SOURCE_IDS[0]));
    const summary = await running;

    expect(abortedBeforeAdapterRelease).toBe(true);
    expect(attempts).toBe(1);
    expect(fake.calls.scans[0]?.diagnostics[0]?.category).toBe("time_budget_exceeded");
    expect(fake.calls.releases).toEqual([SOURCE_IDS[0]]);
    expect(fake.calls.completions).toHaveLength(1);
    expect(summary).toMatchObject({ sourcesSucceeded: 0, sourcesFailed: 1 });
  });

  it("never cost-blocks a source after repeated global deadline queue misses", async () => {
    const queued = source(SOURCE_IDS[0]);
    const fake = fakePorts({
      sources: [queued],
      markSourceAttempted: async ({ fence }) => {
        fake.calls.attempts.push(fence.sourceId);
        fake.advance(100);
      },
    });

    await runLightweightScan({
      ...scheduledInput(fake.ports),
      trigger: "manual",
      slot: "manual",
      now: fake.current(),
      deadlineMs: 100,
      concurrency: 1,
    });
    await runLightweightScan({
      ...scheduledInput(fake.ports),
      trigger: "manual",
      slot: "manual",
      now: fake.current(),
      deadlineMs: 100,
      concurrency: 1,
    });

    expect(fake.calls.health.map(({ health }) => health)).toEqual([
      { status: "healthy", consecutiveFailures: 0, consecutiveBudgetFailures: 0 },
      { status: "healthy", consecutiveFailures: 0, consecutiveBudgetFailures: 0 },
    ]);
  });

  it("makes one bounded-jitter retry for a retryable adapter error", async () => {
    let attempts = 0;
    const fake = fakePorts({
      scrape: async (input) => {
        attempts += 1;
        if (attempts === 1) throw new RetryableScanError("temporary timeout", "network_timeout");
        return result(input.id);
      },
    });

    const summary = await runLightweightScan(scheduledInput(fake.ports));

    expect(attempts).toBe(2);
    expect(fake.calls.sleeps).toEqual([500]);
    expect(summary.sourcesSucceeded).toBe(1);
  });

  it("ingests useful partial data from the first attempt when its retry throws", async () => {
    let attempts = 0;
    const validJob = {
      sourceJobId: "job-1",
      canonicalUrl: "https://example.com/jobs/1",
      title: "Software Engineer",
      locations: [],
      remoteStatus: "unknown" as const,
      compensation: null,
      compensationText: null,
      descriptionHtml: "",
      descriptionText: "",
      sourcePostedAt: null,
      sourceUpdatedAt: null,
      sourceValidThrough: null,
    };
    const fake = fakePorts({
      scrape: async (input) => {
        attempts += 1;
        if (attempts === 2) throw new Error("retry failed");
        return result(input.id, {
          complete: false,
          emptyResultConfirmed: false,
          jobs: [validJob],
          diagnostics: [
            { category: "network_timeout", message: "first attempt partial", retryable: true },
          ],
        });
      },
    });

    await runLightweightScan(scheduledInput(fake.ports));

    expect(attempts).toBe(2);
    expect(fake.calls.ingested).toHaveLength(1);
    expect(fake.calls.ingested[0]).toMatchObject({ complete: false, jobs: [validJob] });
    expect(fake.calls.scans[0]).toMatchObject({ observedCount: 1, complete: false });
  });

  it("keeps the higher-job partial when the retry returns another incomplete result", async () => {
    let attempts = 0;
    const fake = fakePorts({
      scrape: async (input) => {
        attempts += 1;
        return result(input.id, {
          complete: false,
          emptyResultConfirmed: false,
          jobs: attempts === 1 ? [scrapedJob("one")] : [scrapedJob("one"), scrapedJob("two")],
          diagnostics: [
            {
              category: attempts === 1 ? "network_timeout" : "pagination_incomplete",
              message: `attempt ${attempts}`,
              retryable: attempts === 1,
            },
          ],
        });
      },
    });

    await runLightweightScan(scheduledInput(fake.ports));

    expect(attempts).toBe(2);
    expect(fake.calls.ingested[0]).toMatchObject({ complete: false, jobs: [{}, {}] });
    expect(fake.calls.ingested[0]?.diagnostics.map(({ category }) => category)).toEqual([
      "network_timeout",
      "pagination_incomplete",
    ]);
  });

  it("keeps a valid partial when the retry payload is invalid", async () => {
    let attempts = 0;
    const fake = fakePorts({
      scrape: async (input) => {
        attempts += 1;
        if (attempts === 2) return { invalid: true } as unknown as ScrapeResult;
        return result(input.id, {
          complete: false,
          emptyResultConfirmed: false,
          jobs: [scrapedJob("one")],
          diagnostics: [
            { category: "network_timeout", message: "partial timeout", retryable: true },
          ],
        });
      },
    });

    await runLightweightScan(scheduledInput(fake.ports));

    expect(fake.calls.ingested[0]).toMatchObject({ complete: false, jobs: [{}] });
    expect(fake.calls.ingested[0]?.diagnostics.at(-1)).toMatchObject({
      category: "payload_invalid",
      retryable: false,
    });
  });

  it("keeps useful partial jobs when a retry returns a nonretryable policy result", async () => {
    let attempts = 0;
    const fake = fakePorts({
      scrape: async (input) => {
        attempts += 1;
        if (attempts === 1) {
          return result(input.id, {
            complete: false,
            emptyResultConfirmed: false,
            jobs: [scrapedJob("one")],
            diagnostics: [
              { category: "network_timeout", message: "partial timeout", retryable: true },
            ],
          });
        }
        return result(input.id, {
          complete: false,
          emptyResultConfirmed: false,
          diagnostics: [
            { category: "policy_disallowed", message: "policy denied", retryable: true },
          ],
        });
      },
    });

    await runLightweightScan(scheduledInput(fake.ports));

    expect(fake.calls.ingested[0]).toMatchObject({ complete: false, jobs: [{}] });
    expect(fake.calls.ingested[0]?.diagnostics.at(-1)).toMatchObject({
      category: "policy_disallowed",
      retryable: false,
    });
    expect(fake.calls.health[0]?.health.status).toBe("policy_blocked");
  });

  it("prefers a later trusted complete result over an earlier useful partial", async () => {
    let attempts = 0;
    const fake = fakePorts({
      scrape: async (input) => {
        attempts += 1;
        if (attempts === 1) {
          return result(input.id, {
            complete: false,
            emptyResultConfirmed: false,
            jobs: [scrapedJob("partial")],
            diagnostics: [
              { category: "network_timeout", message: "partial timeout", retryable: true },
            ],
          });
        }
        return result(input.id, { jobs: [scrapedJob("complete")], emptyResultConfirmed: false });
      },
    });

    const summary = await runLightweightScan(scheduledInput(fake.ports));

    expect(summary.sourcesSucceeded).toBe(1);
    expect(fake.calls.ingested[0]).toMatchObject({
      complete: true,
      jobs: [{ sourceJobId: "complete" }],
      diagnostics: [],
    });
  });

  it("does not begin a retry after the deadline", async () => {
    let attempts = 0;
    const fake = fakePorts({
      scrape: async () => {
        attempts += 1;
        fake.advance(240_000);
        throw new RetryableScanError("temporary timeout", "network_timeout");
      },
    });

    await runLightweightScan(scheduledInput(fake.ports));

    expect(attempts).toBe(1);
    expect(fake.calls.sleeps).toEqual([]);
  });

  it.each(["policy_disallowed", "captcha_detected", "browser_blocked"] as const)(
    "does not retry %s and policy-blocks the source",
    async (category) => {
      let attempts = 0;
      const fake = fakePorts({
        scrape: async (input) => {
          attempts += 1;
          return result(input.id, {
            complete: false,
            diagnostics: [{ category, message: "access denied", retryable: true }],
          });
        },
      });

      await runLightweightScan(scheduledInput(fake.ports));

      expect(attempts).toBe(1);
      expect(fake.calls.health[0]?.health.status).toBe("policy_blocked");
      expect(fake.calls.ingested[0]?.diagnostics[0]?.retryable).toBe(false);
    },
  );

  it.each([
    "policy_disallowed",
    "captcha_detected",
    "browser_blocked",
    "time_budget_exceeded",
  ] as const)(
    "does not retry a thrown %s outcome even when the error is marked retryable",
    async (category) => {
      let attempts = 0;
      const fake = fakePorts({
        scrape: async () => {
          attempts += 1;
          throw new RetryableScanError("must not retry", category);
        },
      });

      await runLightweightScan(scheduledInput(fake.ports));

      expect(attempts).toBe(1);
      expect(fake.calls.sleeps).toEqual([]);
      expect(fake.calls.scans[0]?.diagnostics[0]?.retryable).toBe(false);
    },
  );

  it("fails closed when a policy diagnostic is incorrectly paired with a complete flag", async () => {
    const fake = fakePorts({
      scrape: async (input) =>
        result(input.id, {
          complete: true,
          diagnostics: [
            {
              category: "policy_disallowed",
              message: "robots policy denied access",
              retryable: false,
            },
          ],
        }),
    });

    const summary = await runLightweightScan(scheduledInput(fake.ports));

    expect(summary.sourcesFailed).toBe(1);
    expect(fake.calls.health[0]?.health.status).toBe("policy_blocked");
    expect(fake.calls.health[0]).not.toHaveProperty("lastSucceededAt");
    expect(fake.calls.ingested[0]?.complete).toBe(false);
  });

  it("treats a complete zero-job result as incomplete unless emptyResultConfirmed is true", async () => {
    const fake = fakePorts({
      scrape: async (input) =>
        result(input.id, { complete: true, emptyResultConfirmed: false, jobs: [] }),
    });

    const summary = await runLightweightScan(scheduledInput(fake.ports));

    expect(summary.sourcesFailed).toBe(1);
    expect(fake.calls.ingested[0]).toMatchObject({
      complete: false,
      emptyResultConfirmed: false,
    });
    expect(fake.calls.health[0]).not.toHaveProperty("lastSucceededAt");
  });

  it.each(["zero_result_anomaly", "pagination_incomplete"] as const)(
    "treats a complete result with %s as incomplete",
    async (category) => {
      const fake = fakePorts({
        scrape: async (input) =>
          result(input.id, {
            complete: true,
            emptyResultConfirmed: true,
            jobs: category === "pagination_incomplete" ? [scrapedJob("partial")] : [],
            diagnostics: [{ category, message: "trust broken", retryable: false }],
          }),
      });

      await runLightweightScan(scheduledInput(fake.ports));

      expect(fake.calls.ingested[0]).toMatchObject({
        complete: false,
        emptyResultConfirmed: false,
      });
      expect(fake.calls.health[0]).not.toHaveProperty("lastSucceededAt");
    },
  );

  it("allows qualification warnings on an otherwise trusted complete result", async () => {
    const fake = fakePorts({
      scrape: async (input) =>
        result(input.id, {
          complete: true,
          emptyResultConfirmed: false,
          jobs: [scrapedJob("qualified")],
          diagnostics: [
            {
              category: "qualification_parse_warning",
              message: "qualification groups uncertain",
              retryable: false,
            },
          ],
        }),
    });

    const summary = await runLightweightScan(scheduledInput(fake.ports));

    expect(summary.sourcesSucceeded).toBe(1);
    expect(fake.calls.ingested[0]?.complete).toBe(true);
    expect(fake.calls.health[0]?.lastSucceededAt).toBeInstanceOf(Date);
  });

  it("does not retry a time-budget result", async () => {
    let attempts = 0;
    const fake = fakePorts({
      scrape: async (input) => {
        attempts += 1;
        return result(input.id, {
          complete: false,
          diagnostics: [
            { category: "time_budget_exceeded", message: "budget exhausted", retryable: true },
          ],
        });
      },
    });

    await runLightweightScan(scheduledInput(fake.ports));

    expect(attempts).toBe(1);
    expect(fake.calls.health[0]?.health.consecutiveBudgetFailures).toBe(1);
    expect(fake.calls.ingested[0]?.diagnostics[0]?.retryable).toBe(false);
  });

  it("schema-validates a partial result, ingests it without marking source success, and records incomplete", async () => {
    const partial = result(SOURCE_IDS[0], {
      complete: false,
      emptyResultConfirmed: false,
      diagnostics: [
        { category: "pagination_incomplete", message: "later page failed", retryable: false },
      ],
    });
    const fake = fakePorts({
      scrape: async () => partial,
      ingest: async () => ingestSummary(),
    });

    const summary = await runLightweightScan(scheduledInput(fake.ports));

    expect(fake.calls.ingested).toEqual([partial]);
    expect(fake.calls.scans[0]).toMatchObject({ complete: false, observedCount: 0 });
    expect(fake.calls.health[0]).not.toHaveProperty("lastSucceededAt");
    expect(fake.calls.health[0]).not.toHaveProperty("lastJobCount");
    expect(summary).toMatchObject({ sourcesSucceeded: 0, sourcesFailed: 1 });
  });

  it("updates successful source metadata only after complete ingestion", async () => {
    const fake = fakePorts({
      scrape: async (input) => result(input.id, { emptyResultConfirmed: true }),
    });

    const summary = await runLightweightScan(scheduledInput(fake.ports));

    expect(fake.calls.attempts).toEqual([SOURCE_IDS[0]]);
    expect(fake.calls.health[0]).toMatchObject({
      health: { status: "healthy", consecutiveFailures: 0 },
      lastJobCount: 0,
    });
    expect(fake.calls.health[0]?.lastSucceededAt).toBeInstanceOf(Date);
    expect(summary).toMatchObject({ sourcesSucceeded: 1, sourcesFailed: 0 });
  });

  it("carries an exact lightweight lease fence through every durable source write", async () => {
    const writes: unknown[] = [];
    const fake = fakePorts({
      markSourceAttempted: async (input) => {
        writes.push({ kind: "attempt", input });
      },
      ingest: async (input) => {
        writes.push({ kind: "ingest", input });
        return ingestSummary();
      },
      updateSourceHealth: async (input) => {
        writes.push({ kind: "health", input });
      },
    });

    await runLightweightScan(scheduledInput(fake.ports));

    expect(writes).toEqual([
      expect.objectContaining({
        kind: "attempt",
        input: expect.objectContaining({
          fence: {
            scanRunId: "20000000-0000-4000-8000-000000000001",
            sourceId: SOURCE_IDS[0],
          },
        }),
      }),
      expect.objectContaining({
        kind: "ingest",
        input: expect.objectContaining({
          fence: {
            scanRunId: "20000000-0000-4000-8000-000000000001",
            sourceId: SOURCE_IDS[0],
          },
        }),
      }),
      expect.objectContaining({
        kind: "health",
        input: expect.objectContaining({
          fence: {
            scanRunId: "20000000-0000-4000-8000-000000000001",
            sourceId: SOURCE_IDS[0],
          },
        }),
      }),
    ]);
  });

  it("carries the same fence into the terminal source-scan fallback", async () => {
    const records: unknown[] = [];
    const fake = fakePorts({
      ingest: async () => {
        throw new Error("force transactional rollback");
      },
      recordSourceScan: async (input) => {
        records.push(input);
      },
    });

    await runLightweightScan(scheduledInput(fake.ports));

    expect(records).toEqual([
      expect.objectContaining({
        fence: {
          scanRunId: "20000000-0000-4000-8000-000000000001",
          sourceId: SOURCE_IDS[0],
        },
      }),
    ]);
  });

  it("persists lastAttemptedAt before invoking the adapter", async () => {
    let attemptedBeforeAdapter = false;
    const fake = fakePorts({
      scrape: async (input) => {
        attemptedBeforeAdapter = fake.calls.attempts.includes(input.id);
        return result(input.id);
      },
    });

    await runLightweightScan(scheduledInput(fake.ports));

    expect(attemptedBeforeAdapter).toBe(true);
  });

  it("rechecks the deadline after lastAttemptedAt persistence before the first adapter call", async () => {
    let adapterCalls = 0;
    const fake = fakePorts({
      scrape: async (input) => {
        adapterCalls += 1;
        return result(input.id);
      },
      markSourceAttempted: async ({ fence }) => {
        fake.calls.attempts.push(fence.sourceId);
        fake.advance(240_000);
      },
    });

    await runLightweightScan(scheduledInput(fake.ports));

    expect(adapterCalls).toBe(0);
    expect(fake.calls.scans[0]?.diagnostics[0]?.category).toBe("time_budget_exceeded");
    expect(fake.calls.health[0]?.health).toEqual({
      status: "healthy",
      consecutiveFailures: 0,
      consecutiveBudgetFailures: 0,
    });
  });

  it("rechecks the deadline after retry sleep before invoking the adapter again", async () => {
    let adapterCalls = 0;
    const fake = fakePorts({
      scrape: async (input) => {
        adapterCalls += 1;
        return result(input.id, {
          complete: false,
          emptyResultConfirmed: false,
          diagnostics: [
            { category: "network_timeout", message: "temporary timeout", retryable: true },
          ],
        });
      },
    });

    await runLightweightScan({ ...scheduledInput(fake.ports), deadlineMs: 400 });

    expect(adapterCalls).toBe(1);
    expect(fake.calls.sleeps).toEqual([350]);
  });

  it("rejects invalid payloads before ingestion and records a terminal failure", async () => {
    const fake = fakePorts({ scrape: async () => ({ nope: true }) as unknown as ScrapeResult });

    const summary = await runLightweightScan(scheduledInput(fake.ports));

    expect(fake.calls.ingested).toEqual([]);
    expect(fake.calls.scans[0]?.diagnostics[0]?.category).toBe("payload_invalid");
    expect(fake.calls.health).toHaveLength(1);
    expect(fake.calls.releases).toEqual([SOURCE_IDS[0]]);
    expect(summary.sourcesFailed).toBe(1);
    expect(fake.calls.completions[0]).not.toHaveProperty("status");
  });

  it("fails closed for an unregistered adapter and releases its lease", async () => {
    const fake = fakePorts({ sources: [source(SOURCE_IDS[0], "missing")] });

    await runLightweightScan(scheduledInput(fake.ports));

    expect(fake.calls.scans[0]?.diagnostics[0]).toMatchObject({
      category: "markup_changed",
      retryable: false,
    });
    expect(fake.calls.releases).toEqual([SOURCE_IDS[0]]);
  });

  it("records terminal outcomes and releases every lease across adapter and ingestion exceptions", async () => {
    const fake = fakePorts({
      sources: SOURCE_IDS.slice(0, 2).map((id) => source(id)),
      scrape: async (input) => {
        if (input.id === SOURCE_IDS[0]) throw new Error("adapter exploded");
        return result(input.id);
      },
      ingest: async () => {
        throw new Error("database rejected ingestion");
      },
    });

    const summary = await runLightweightScan(scheduledInput(fake.ports));

    expect(summary.sourcesFailed).toBe(2);
    expect(fake.calls.scans).toHaveLength(2);
    expect(fake.calls.health).toHaveLength(2);
    expect(fake.calls.releases).toEqual(SOURCE_IDS.slice(0, 2));
  });

  it("retains the validated observed count when ingestion fails", async () => {
    const validJob = {
      sourceJobId: "job-1",
      canonicalUrl: "https://example.com/jobs/1",
      title: "Software Engineer",
      locations: [],
      remoteStatus: "unknown" as const,
      compensation: null,
      compensationText: null,
      descriptionHtml: "",
      descriptionText: "",
      sourcePostedAt: null,
      sourceUpdatedAt: null,
      sourceValidThrough: null,
    };
    const fake = fakePorts({
      scrape: async (input) => result(input.id, { jobs: [validJob] }),
      ingest: async () => {
        throw new Error("ingestion failed");
      },
    });

    await runLightweightScan(scheduledInput(fake.ports));

    expect(fake.calls.scans[0]).toMatchObject({ observedCount: 1, complete: false });
    expect(fake.calls.scans[0]?.diagnostics[0]?.category).toBe("unexpected_error");
  });

  it("attempts health persistence and lease release when source-scan persistence fails", async () => {
    const health: Parameters<ScanPorts["updateSourceHealth"]>[0][] = [];
    const fake = fakePorts({
      ingest: async () => {
        throw new Error("transactional ingestion failed");
      },
      recordSourceScan: async () => {
        throw new Error("source scan write failed");
      },
      updateSourceHealth: async (input) => {
        health.push(input);
      },
    });

    const summary = await runLightweightScan(scheduledInput(fake.ports));

    expect(health).toHaveLength(1);
    expect(fake.calls.releases).toEqual([SOURCE_IDS[0]]);
    expect(summary.sourcesFailed).toBe(1);
  });

  it("deduplicates apply-now and goal IDs within the run and completes with an accurate partial summary", async () => {
    const fake = fakePorts({
      sources: SOURCE_IDS.slice(0, 3).map((id) => source(id)),
      scrape: async (input) => {
        if (input.id === SOURCE_IDS[2]) throw new Error("failed");
        return result(input.id);
      },
      ingest: async ({ source }) => {
        if (source.id === SOURCE_IDS[0]) {
          return ingestSummary({
            newApplyNowJobIds: [JOB_IDS[0], JOB_IDS[0]],
            newGoalJobIds: [JOB_IDS[1]],
          });
        }
        return ingestSummary({
          newApplyNowJobIds: [JOB_IDS[0]],
          newGoalJobIds: [JOB_IDS[1]],
        });
      },
    });

    const summary = await runLightweightScan(scheduledInput(fake.ports));

    expect(summary).toMatchObject({
      sourcesSucceeded: 2,
      sourcesFailed: 1,
      newApplyNowJobIds: [JOB_IDS[0]],
      newGoalJobIds: [JOB_IDS[1]],
    });
    expect(fake.calls.completions[0]).not.toHaveProperty("status");
    expect(fake.calls.completions[0]).not.toHaveProperty("summary");
    expect(fake.calls.completions[0]).not.toHaveProperty("expectedSources");
    expect(fake.calls.completions[0]).not.toHaveProperty("completedSources");
  });
});

describe("createAdapterRegistry", () => {
  it("rejects duplicate registrations instead of silently changing the selected adapter", () => {
    const adapter = {
      adapterType: "test",
      version: "v1",
      detect: async () => null,
      scrape: async (input: SourceConfig) => result(input.id),
    };
    expect(() => createAdapterRegistry([adapter, adapter])).toThrow("duplicate adapter");
  });
});
