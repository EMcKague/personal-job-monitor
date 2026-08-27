import type { IngestSummary, ScrapeResult, SourceConfig } from "@job-monitor/core";
import { describe, expect, it, vi } from "vitest";
import { createAdapterRegistry } from "../adapter-registry";
import {
  RetryableScanError,
  runLightweightScan,
  type LeasedScanSource,
  type ScanPorts,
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
  scrape?: (input: SourceConfig) => Promise<ScrapeResult>;
  ingest?: ScanPorts["ingestResult"];
  recordSourceScan?: ScanPorts["recordSourceScan"];
  updateSourceHealth?: ScanPorts["updateSourceHealth"];
};

function fakePorts(options: FakeOptions = {}) {
  let currentMs = Date.parse("2026-08-26T12:10:00.000Z");
  let manualSequence = 0;
  const createdKeys = new Set<string>();
  const calls = {
    order: [] as string[],
    runKeys: [] as string[],
    leases: [] as Parameters<ScanPorts["leaseSources"]>[0][],
    attempts: [] as string[],
    ingested: [] as ScrapeResult[],
    scans: [] as Parameters<ScanPorts["recordSourceScan"]>[0][],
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
    now: () => new Date(currentMs),
    random: () => 0.5,
    randomId: () => `manual-${++manualSequence}`,
    sleep: async (ms) => {
      calls.sleeps.push(ms);
      currentMs += ms;
    },
    createRun: async (input) => {
      calls.order.push("create-run");
      calls.runKeys.push(input.idempotencyKey);
      const created = !createdKeys.has(input.idempotencyKey);
      createdKeys.add(input.idempotencyKey);
      return { created, scanRunId: "20000000-0000-4000-8000-000000000001" };
    },
    leaseSources: async (input) => {
      calls.order.push("lease-sources");
      calls.leases.push(input);
      const available = options.sources ?? [source(SOURCE_IDS[0])];
      return input.requestedSourceId
        ? available.filter(({ id }) => id === input.requestedSourceId)
        : available;
    },
    markSourceAttempted: async ({ sourceId }) => {
      calls.attempts.push(sourceId);
    },
    ingestResult:
      options.ingest ??
      (async ({ result: scrapeResult }) => {
        calls.ingested.push(scrapeResult);
        return ingestSummary();
      }),
    recordSourceScan:
      options.recordSourceScan ??
      (async (input) => {
        calls.scans.push(input);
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
    },
  };
  return {
    ports,
    calls,
    advance(ms: number) {
      currentMs += ms;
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

  it("passes requestedSourceId into leasing so the port leases and runs only that source", async () => {
    const fake = fakePorts({ sources: SOURCE_IDS.slice(0, 2).map((id) => source(id)) });

    await runLightweightScan({
      ...scheduledInput(fake.ports),
      trigger: "manual",
      slot: "manual",
      requestedSourceId: SOURCE_IDS[1],
    });

    expect(fake.calls.leases[0]?.requestedSourceId).toBe(SOURCE_IDS[1]);
    expect(fake.calls.attempts).toEqual([SOURCE_IDS[1]]);
    expect(fake.calls.releases).toEqual([SOURCE_IDS[1]]);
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
      ingest: async ({ result: value }) => {
        fake.calls.ingested.push(value);
        return ingestSummary();
      },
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

    await runLightweightScan(scheduledInput(fake.ports));

    expect(fake.calls.attempts).toEqual([SOURCE_IDS[0]]);
    expect(fake.calls.health[0]).toMatchObject({
      health: { status: "healthy", consecutiveFailures: 0 },
      lastJobCount: 0,
    });
    expect(fake.calls.health[0]?.lastSucceededAt).toBeInstanceOf(Date);
    expect(fake.calls.completions[0]?.status).toBe("complete");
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

  it("rejects invalid payloads before ingestion and records a terminal failure", async () => {
    const fake = fakePorts({ scrape: async () => ({ nope: true }) as unknown as ScrapeResult });

    const summary = await runLightweightScan(scheduledInput(fake.ports));

    expect(fake.calls.ingested).toEqual([]);
    expect(fake.calls.scans[0]?.diagnostics[0]?.category).toBe("payload_invalid");
    expect(fake.calls.health).toHaveLength(1);
    expect(fake.calls.releases).toEqual([SOURCE_IDS[0]]);
    expect(summary.sourcesFailed).toBe(1);
    expect(fake.calls.completions[0]?.status).toBe("failed");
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
    expect(fake.calls.completions[0]).toMatchObject({
      status: "partial",
      completedSources: 3,
      summary: {
        sourcesSucceeded: 2,
        sourcesFailed: 1,
        newApplyNowJobIds: [JOB_IDS[0]],
        newGoalJobIds: [JOB_IDS[1]],
      },
    });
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
