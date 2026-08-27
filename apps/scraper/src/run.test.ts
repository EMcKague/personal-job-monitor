import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type {
  BrowserAssignments,
  ScrapeResult,
  SourceAssignment,
  WorkerSummary,
} from "@job-monitor/core";
import { format } from "prettier";
import { describe, expect, it } from "vitest";
import type { ScraperApiClient } from "./api-client";
import { parseCliArguments, resolveCliTrigger, runCli } from "./cli";
import { runBrowserScan, type WorkerClock } from "./run";

const RUN_ID = "10000000-0000-4000-8000-000000000001";
const OTHER_RUN_ID = "10000000-0000-4000-8000-000000000002";
const START_MS = Date.parse("2026-08-26T12:00:00.000Z");

function sourceId(index: number): string {
  return `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
}

function assignment(index: number, overrides: Partial<SourceAssignment> = {}): SourceAssignment {
  return {
    id: sourceId(index),
    name: `Source ${index + 1}`,
    url: `https://careers.example.com/jobs/${index + 1}`,
    adapterType: "playwright",
    adapterConfig: {},
    leaseOwner: RUN_ID,
    budgetMs: 240_000,
    ...overrides,
  };
}

function scrapeResult(
  source: SourceAssignment,
  overrides: Partial<ScrapeResult> = {},
): ScrapeResult {
  return {
    sourceId: source.id,
    adapterVersion: "playwright-v1",
    startedAt: "2026-08-26T12:00:00.000Z",
    finishedAt: "2026-08-26T12:00:01.000Z",
    complete: true,
    emptyResultConfirmed: false,
    jobs: [
      {
        sourceJobId: `job-${source.id}`,
        canonicalUrl: `${source.url}/job-1`,
        title: "Software Engineer",
        locations: [],
        remoteStatus: "unknown",
        compensation: null,
        compensationText: null,
        descriptionHtml: "",
        descriptionText: "",
        sourcePostedAt: null,
        sourceUpdatedAt: null,
        sourceValidThrough: null,
      },
    ],
    diagnostics: [],
    ...overrides,
  };
}

function incompleteResult(
  source: SourceAssignment,
  category: "network_timeout" | "captcha_detected" = "network_timeout",
  retryable = true,
): ScrapeResult {
  return scrapeResult(source, {
    complete: false,
    emptyResultConfirmed: false,
    jobs: [],
    diagnostics: [{ category, message: "Safe source failure", retryable }],
  });
}

function assignments(sources: SourceAssignment[]): BrowserAssignments {
  return { scanRunId: RUN_ID, sources };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: resolvePromise };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 12; index += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function apiClient(
  sourceAssignments: BrowserAssignments,
  overrides: Partial<ScraperApiClient> = {},
): {
  api: ScraperApiClient;
  ingested: string[];
  completions: Array<{ scanRunId: string; finishedAt: string; workerSummary: WorkerSummary }>;
} {
  const ingested: string[] = [];
  const completions: Array<{
    scanRunId: string;
    finishedAt: string;
    workerSummary: WorkerSummary;
  }> = [];
  const api: ScraperApiClient = {
    createRun: async () => sourceAssignments,
    ingest: async (input) => {
      ingested.push(input.sourceId);
      return {
        accepted: true,
        summary: {
          discovered: 0,
          updated: 0,
          inactivated: 0,
          reactivated: 0,
          newApplyNowJobIds: [],
          newGoalJobIds: [],
        },
      };
    },
    complete: async (input) => {
      completions.push(input);
      return { finalized: true, notificationQueued: false };
    },
    ...overrides,
  };
  return { api, ingested, completions };
}

class ManualClock implements WorkerClock {
  #now = START_MS;
  #nextId = 1;
  #timers: Array<{ id: number; at: number; callback: () => void; cleared: boolean }> = [];

  now = (): number => this.#now;

  setTimeout = (callback: () => void, delayMs: number): unknown => {
    const timer = { id: this.#nextId++, at: this.#now + delayMs, callback, cleared: false };
    this.#timers.push(timer);
    return timer.id;
  };

  clearTimeout = (handle: unknown): void => {
    const timer = this.#timers.find(({ id }) => id === handle);
    if (timer !== undefined) timer.cleared = true;
  };

  advance(milliseconds: number): void {
    const target = this.#now + milliseconds;
    while (true) {
      const due = this.#timers
        .filter(({ at, cleared }) => !cleared && at <= target)
        .sort((left, right) => left.at - right.at || left.id - right.id)[0];
      if (due === undefined) break;
      due.cleared = true;
      this.#now = due.at;
      due.callback();
    }
    this.#now = target;
  }
}

describe("browser worker orchestration", () => {
  it("caps concurrency at two and classifies independent scrape and ingest failures", async () => {
    const sources = [assignment(0), assignment(1), assignment(2), assignment(3)];
    const gates = new Map(sources.map((source) => [source.id, deferred<ScrapeResult>()]));
    let active = 0;
    let maximumActive = 0;
    const started: string[] = [];
    const base = apiClient(assignments(sources));
    const originalIngest = base.api.ingest;
    base.api.ingest = async (input) => {
      if (input.sourceId === sources[2]?.id) {
        throw Object.assign(new Error("stale lease"), { status: 409 });
      }
      return originalIngest(input);
    };

    const pending = runBrowserScan({
      trigger: "manual",
      api: base.api,
      scrape: async (source) => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        started.push(source.id);
        try {
          return await gates.get(source.id)!.promise;
        } finally {
          active -= 1;
        }
      },
    });

    await settle();
    expect(started).toEqual([sources[0]?.id, sources[1]?.id]);
    gates.get(sources[0]!.id)!.resolve(scrapeResult(sources[0]!));
    await settle();
    expect(started).toContain(sources[2]?.id);
    gates.get(sources[1]!.id)!.resolve(incompleteResult(sources[1]!, "captcha_detected", false));
    await settle();
    expect(started).toContain(sources[3]?.id);
    gates.get(sources[2]!.id)!.resolve(scrapeResult(sources[2]!));
    gates.get(sources[3]!.id)!.resolve(scrapeResult(sources[3]!));

    await expect(pending).resolves.toEqual({
      succeeded: 2,
      failed: 2,
      durationMs: expect.any(Number),
    });
    expect(maximumActive).toBe(2);
    expect(base.ingested.sort()).toEqual([sources[0]!.id, sources[1]!.id, sources[3]!.id].sort());
    expect(base.completions).toHaveLength(1);
    expect(base.completions[0]).toMatchObject({
      scanRunId: RUN_ID,
      workerSummary: { succeeded: 2, failed: 2 },
    });
  });

  it("retries a retryable result once and never retries CAPTCHA", async () => {
    const sources = [assignment(0), assignment(1)];
    const attempts = new Map<string, number>();
    const base = apiClient(assignments(sources));

    const summary = await runBrowserScan({
      trigger: "manual",
      api: base.api,
      scrape: async (source) => {
        const attempt = (attempts.get(source.id) ?? 0) + 1;
        attempts.set(source.id, attempt);
        if (source.id === sources[0]?.id && attempt === 1) return incompleteResult(source);
        if (source.id === sources[1]?.id) {
          return incompleteResult(source, "captcha_detected", false);
        }
        return scrapeResult(source);
      },
    });

    expect(summary).toMatchObject({ succeeded: 1, failed: 1 });
    expect(Object.fromEntries(attempts)).toEqual({
      [sources[0]!.id]: 2,
      [sources[1]!.id]: 1,
    });
    expect(base.ingested.sort()).toEqual(sources.map(({ id }) => id).sort());
  });

  it("aborts one source at the exact four-minute assignment budget and ingests an incomplete result", async () => {
    const clock = new ManualClock();
    const source = assignment(0);
    const base = apiClient(assignments([source]));
    let aborted = false;
    const pending = runBrowserScan({
      trigger: "manual",
      api: base.api,
      clock,
      scrape: async (_source, signal) => {
        signal.addEventListener("abort", () => {
          aborted = true;
        });
        return await new Promise<ScrapeResult>(() => undefined);
      },
    });

    await settle();
    clock.advance(240_000);
    const summary = await pending;

    expect(aborted).toBe(true);
    expect(summary).toEqual({ succeeded: 0, failed: 1, durationMs: 240_000 });
    expect(base.ingested).toEqual([source.id]);
    expect(base.completions).toHaveLength(1);
  });

  it("aborts the run at 20 minutes, does not start queued scrapes, and completes exactly once", async () => {
    const clock = new ManualClock();
    const sources = Array.from({ length: 12 }, (_, index) => assignment(index));
    const base = apiClient(assignments(sources));
    const started: string[] = [];
    const pending = runBrowserScan({
      trigger: "manual",
      api: base.api,
      clock,
      scrape: async (source) => {
        started.push(source.id);
        return await new Promise<ScrapeResult>(() => undefined);
      },
    });

    await settle();
    for (let interval = 0; interval < 5; interval += 1) {
      clock.advance(240_000);
      await settle();
    }
    const summary = await pending;

    expect(summary).toEqual({ succeeded: 0, failed: 12, durationMs: 1_200_000 });
    expect(started).toHaveLength(10);
    expect(base.ingested).toHaveLength(12);
    expect(base.completions).toHaveLength(1);
    expect(base.completions[0]?.workerSummary).toEqual(summary);
  });

  it("calls completion from finally after a run exists and then propagates infrastructure failure", async () => {
    const source = assignment(0, { leaseOwner: OTHER_RUN_ID });
    const base = apiClient(assignments([source]));

    await expect(
      runBrowserScan({
        trigger: "manual",
        api: base.api,
        scrape: async (value) => scrapeResult(value),
      }),
    ).rejects.toThrow("lease owner");
    expect(base.completions).toHaveLength(1);
  });
});

describe("browser worker CLI", () => {
  it("accepts one UUID and resolves scheduled versus manual triggers from the event", () => {
    const id = sourceId(0);
    expect(parseCliArguments([])).toEqual({});
    expect(parseCliArguments([`--source-id=${id}`])).toEqual({ sourceId: id });
    expect(resolveCliTrigger({ GITHUB_EVENT_NAME: "schedule" }, undefined)).toBe("schedule");
    expect(resolveCliTrigger({ GITHUB_EVENT_NAME: "schedule" }, id)).toBe("schedule");
    expect(resolveCliTrigger({ GITHUB_EVENT_NAME: "workflow_dispatch" }, undefined)).toBe("manual");
    expect(resolveCliTrigger({}, id)).toBe("manual");
    expect(() => parseCliArguments(["--source-id=not-a-uuid"])).toThrow();
    expect(() => parseCliArguments(["--unknown"])).toThrow();
  });

  it("returns zero for source failures, one for infrastructure failure, and always closes a launched browser", async () => {
    const closes: number[] = [];
    const fakeBrowser = { close: async () => void closes.push(1) };
    const client = apiClient(assignments([])).api;
    const dependencies = {
      launchBrowser: async () => fakeBrowser,
      createApiClient: () => client,
      logError: () => undefined,
    };

    const sourceFailureCode = await runCli(
      [],
      { GITHUB_EVENT_NAME: "workflow_dispatch" },
      {
        ...dependencies,
        runScan: async () => ({ succeeded: 0, failed: 3, durationMs: 1 }),
      },
    );
    const infrastructureCode = await runCli(
      [],
      {},
      {
        ...dependencies,
        runScan: async () => {
          throw new Error("infrastructure failed");
        },
      },
    );

    expect(sourceFailureCode).toBe(0);
    expect(infrastructureCode).toBe(1);
    expect(closes).toHaveLength(2);
  });

  it("rejects a scheduled source narrowing argument before launching Chromium", async () => {
    let launches = 0;
    const code = await runCli(
      [`--source-id=${sourceId(0)}`],
      { GITHUB_EVENT_NAME: "schedule" },
      {
        launchBrowser: async () => {
          launches += 1;
          return { close: async () => undefined };
        },
        createApiClient: () => apiClient(assignments([])).api,
        runScan: async () => ({ succeeded: 0, failed: 0, durationMs: 0 }),
        logError: () => undefined,
      },
    );

    expect(code).toBe(1);
    expect(launches).toBe(0);
  });
});

describe("GitHub browser scan workflow", () => {
  it("is valid YAML with two local schedules, a manual UUID input, and a 20-minute Chromium job", async () => {
    const path = fileURLToPath(
      new URL("../../../.github/workflows/browser-scan.yml", import.meta.url),
    );
    const yaml = await readFile(path, "utf8");

    await expect(format(yaml, { parser: "yaml" })).resolves.toContain(
      "name: Browser job-board scan",
    );
    expect(yaml.match(/timezone:\s*["']America\/Denver["']/g)).toHaveLength(2);
    expect(yaml).toMatch(/cron:\s*["']0 6 \* \* \*["']/);
    expect(yaml).toMatch(/cron:\s*["']0 17 \* \* \*["']/);
    expect(yaml).toMatch(/timeout-minutes:\s*20/);
    expect(yaml).toContain("playwright install --with-deps chromium");
    expect(yaml).toContain("inputs.source_id == ''");
    expect(yaml).toContain("inputs.source_id != ''");
    expect(yaml).toContain("SCRAPER_INGEST_SECRET: ${{ secrets.SCRAPER_INGEST_SECRET }}");
  });
});
