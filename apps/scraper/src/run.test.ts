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

  it("propagates a rejected scrape as infrastructure without retry and still completes once", async () => {
    const source = assignment(0);
    const base = apiClient(assignments([source]));
    let attempts = 0;

    await expect(
      runBrowserScan({
        trigger: "manual",
        api: base.api,
        scrape: async () => {
          attempts += 1;
          throw new Error("browser disconnected");
        },
      }),
    ).rejects.toThrow("browser disconnected");
    expect(attempts).toBe(1);
    expect(base.ingested).toEqual([]);
    expect(base.completions).toHaveLength(1);
  });

  it("reserves an API tail and ingests a synthetic budget result when scraping times out", async () => {
    const clock = new ManualClock();
    const source = assignment(0);
    const base = apiClient(assignments([source]));
    const ingested: Array<{
      result: ScrapeResult;
      signalWasLive: boolean;
    }> = [];
    base.api.ingest = async (input, options) => {
      ingested.push({ result: input.result, signalWasLive: options?.signal?.aborted === false });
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
    };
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
    clock.advance(210_000);
    await settle();
    clock.advance(30_000);
    const summary = await pending;

    expect(aborted).toBe(true);
    expect(ingested).toEqual([
      {
        signalWasLive: true,
        result: expect.objectContaining({
          sourceId: source.id,
          complete: false,
          emptyResultConfirmed: false,
          jobs: [],
          diagnostics: [
            {
              category: "time_budget_exceeded",
              message: "The browser source exceeded its time budget.",
              retryable: false,
            },
          ],
        }),
      },
    ]);
    expect(summary).toEqual({ succeeded: 0, failed: 1, durationMs: 210_000 });
    expect(base.completions).toHaveLength(1);
    expect(base.completions[0]?.workerSummary).toEqual(summary);
  });

  it("uses at most one retry before timeout ingestion", async () => {
    const clock = new ManualClock();
    const source = assignment(0);
    const base = apiClient(assignments([source]));
    const results: ScrapeResult[] = [];
    let attempts = 0;
    base.api.ingest = async (input) => {
      results.push(input.result);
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
    };
    const pending = runBrowserScan({
      trigger: "manual",
      api: base.api,
      clock,
      scrape: async (value, signal) => {
        attempts += 1;
        if (attempts === 1) return incompleteResult(value);
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
        return scrapeResult(value);
      },
    });

    await settle();
    clock.advance(210_000);
    await settle();
    clock.advance(30_000);
    const summary = await pending;

    expect(attempts).toBe(2);
    expect(results).toHaveLength(1);
    expect(results[0]?.diagnostics).toEqual([
      {
        category: "time_budget_exceeded",
        message: "The browser source exceeded its time budget.",
        retryable: false,
      },
    ]);
    expect(summary).toEqual({ succeeded: 0, failed: 1, durationMs: 210_000 });
  });

  it("records timeout ingest failure in the completion summary without retrying the API call", async () => {
    const clock = new ManualClock();
    const source = assignment(0);
    const base = apiClient(assignments([source]));
    let ingestAttempts = 0;
    base.api.ingest = async () => {
      ingestAttempts += 1;
      throw new Error("API unavailable");
    };
    const pending = runBrowserScan({
      trigger: "manual",
      api: base.api,
      clock,
      scrape: async (_value, signal) => {
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
        return scrapeResult(source);
      },
    });

    await settle();
    clock.advance(210_000);
    await settle();
    clock.advance(30_000);
    const summary = await pending;

    expect(ingestAttempts).toBe(1);
    expect(summary).toEqual({ succeeded: 0, failed: 1, durationMs: 210_000 });
    expect(base.completions).toHaveLength(1);
    expect(base.completions[0]?.workerSummary).toEqual(summary);
  });

  it("keeps the four-minute source deadline active through its ingest tail", async () => {
    const clock = new ManualClock();
    const source = assignment(0);
    const ingestStarted = deferred<void>();
    const releaseIngest = deferred<Awaited<ReturnType<ScraperApiClient["ingest"]>>>();
    let ingestSignal: AbortSignal | undefined;
    const base = apiClient(assignments([source]));
    base.api.ingest = (async (_input, options?: { signal?: AbortSignal }) => {
      ingestSignal = options?.signal;
      ingestStarted.resolve();
      return await releaseIngest.promise;
    }) as ScraperApiClient["ingest"];
    const pending = runBrowserScan({
      trigger: "manual",
      api: base.api,
      clock,
      scrape: async (value) => scrapeResult(value),
    });
    await ingestStarted.promise;

    clock.advance(240_000);
    await settle();
    const tailWasAborted = ingestSignal?.aborted;
    releaseIngest.resolve({
      accepted: true,
      summary: {
        discovered: 0,
        updated: 0,
        inactivated: 0,
        reactivated: 0,
        newApplyNowJobIds: [],
        newGoalJobIds: [],
      },
    });
    const summary = await pending;

    expect(tailWasAborted).toBe(true);
    expect(summary).toEqual({ succeeded: 0, failed: 1, durationMs: 240_000 });
    expect(base.completions).toHaveLength(1);
  });

  it("invokes completion before the 20-minute deadline even with many hanging sources", async () => {
    const clock = new ManualClock();
    const sources = Array.from({ length: 20 }, (_, index) => assignment(index));
    const completionTimes: number[] = [];
    const base = apiClient(assignments(sources), {
      complete: async (input) => {
        completionTimes.push(clock.now());
        base.completions.push(input);
        return { finalized: true, notificationQueued: false };
      },
    });
    const pending = runBrowserScan({
      trigger: "manual",
      api: base.api,
      clock,
      scrape: async () => await new Promise<ScrapeResult>(() => undefined),
    });
    await settle();

    clock.advance(1_170_000);
    await settle();
    const completionCountBeforeDeadline = completionTimes.length;
    clock.advance(30_000);
    await pending;

    expect(completionCountBeforeDeadline).toBe(1);
    expect(completionTimes[0]! - START_MS).toBeLessThan(1_200_000);
  });

  it("uses the worker cutoff as a neutral stop and does not timeout-ingest queued sources", async () => {
    const clock = new ManualClock();
    const sources = Array.from({ length: 20 }, (_, index) => assignment(index));
    const started: string[] = [];
    const timeoutResults: ScrapeResult[] = [];
    const base = apiClient(assignments(sources));
    base.api.ingest = async (input) => {
      timeoutResults.push(input.result);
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
    };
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
    for (let batch = 0; batch < 5; batch += 1) {
      clock.advance(210_000);
      await settle();
    }
    clock.advance(90_000);
    await settle();
    const summary = await pending;

    expect(started).toHaveLength(12);
    expect(timeoutResults).toHaveLength(10);
    expect(
      timeoutResults.every(
        ({ diagnostics }) => diagnostics[0]?.category === "time_budget_exceeded",
      ),
    ).toBe(true);
    expect(summary).toEqual({ succeeded: 0, failed: 20, durationMs: 1_140_000 });
    expect(base.completions).toHaveLength(1);
    expect(base.completions[0]?.workerSummary).toEqual(summary);
  });

  it("passes the end-to-end deadline through create and an open completion tail", async () => {
    const clock = new ManualClock();
    const completionStarted = deferred<void>();
    const releaseCompletion = deferred<{ finalized: true; notificationQueued: false }>();
    let createSignal: AbortSignal | undefined;
    let completionSignal: AbortSignal | undefined;
    const base = apiClient(assignments([]));
    base.api.createRun = (async (_input, options?: { signal?: AbortSignal }) => {
      createSignal = options?.signal;
      return assignments([]);
    }) as ScraperApiClient["createRun"];
    base.api.complete = (async (_input, options?: { signal?: AbortSignal }) => {
      completionSignal = options?.signal;
      completionStarted.resolve();
      return await releaseCompletion.promise;
    }) as ScraperApiClient["complete"];
    const pending = runBrowserScan({
      trigger: "manual",
      api: base.api,
      clock,
      scrape: async (value) => scrapeResult(value),
    }).catch((error: unknown) => error);
    await completionStarted.promise;

    const createHadLiveDeadline = createSignal instanceof AbortSignal && !createSignal.aborted;
    clock.advance(1_200_000);
    await settle();
    const completionTailWasAborted = completionSignal?.aborted;
    releaseCompletion.resolve({ finalized: true, notificationQueued: false });
    await pending;

    expect(createHadLiveDeadline).toBe(true);
    expect(completionTailWasAborted).toBe(true);
  });

  it("reserves finalization time, does not start queued scrapes, and completes exactly once", async () => {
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
    for (let interval = 0; interval < 4; interval += 1) {
      clock.advance(240_000);
      await settle();
    }
    clock.advance(180_000);
    await settle();
    const summary = await pending;

    expect(summary).toEqual({ succeeded: 0, failed: 12, durationMs: 1_140_000 });
    expect(started).toHaveLength(10);
    expect(base.ingested).toHaveLength(0);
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

  it("returns one when the production adapter cannot create a context on a closed browser", async () => {
    const source = assignment(0);
    const base = apiClient(assignments([source]));
    const fakeBrowser = {
      newContext: async () => {
        throw new Error("browser has been closed");
      },
      close: async () => undefined,
    } as unknown as Awaited<ReturnType<Parameters<typeof runCli>[2]["launchBrowser"]>>;

    const code = await runCli(
      [],
      {},
      {
        launchBrowser: async () => fakeBrowser,
        createApiClient: () => base.api,
        runScan: runBrowserScan,
        logError: () => undefined,
      },
    );

    expect(code).toBe(1);
    expect(base.ingested).toEqual([]);
    expect(base.completions).toHaveLength(1);
  });
});

describe("GitHub browser scan workflow", () => {
  it("parses with exact schedules, pinned setup, scoped secrets, and injection-safe input", async () => {
    const path = fileURLToPath(
      new URL("../../../.github/workflows/browser-scan.yml", import.meta.url),
    );
    const yaml = await readFile(path, "utf8");

    const formatted = await format(yaml, { parser: "yaml" });
    expect(formatted).toContain("name: Browser job-board scan");
    expect(yaml.match(/timezone:\s*["']America\/Denver["']/g)).toHaveLength(2);
    expect(yaml).toMatch(/cron:\s*["']0 6 \* \* \*["']/);
    expect(yaml).toMatch(/cron:\s*["']0 17 \* \* \*["']/);
    expect(yaml).toMatch(/source_id:[\s\S]*?required:\s*false[\s\S]*?type:\s*string/);
    expect(yaml).toMatch(/timeout-minutes:\s*30/);
    expect(yaml).toContain("uses: actions/checkout@v4");
    expect(yaml).toContain("uses: pnpm/action-setup@v4");
    expect(yaml).toMatch(/version:\s*9\.12\.0/);
    expect(yaml).toContain("uses: actions/setup-node@v4");
    expect(yaml).toMatch(/node-version:\s*22/);
    expect(yaml).toContain("pnpm install --frozen-lockfile");
    expect(yaml).toContain("playwright install --with-deps chromium");
    expect(yaml).toContain("inputs.source_id == ''");
    expect(yaml).toContain("inputs.source_id != ''");
    expect(yaml.match(/APP_URL:\s*\$\{\{ secrets\.APP_URL \}\}/g)).toHaveLength(2);
    expect(
      yaml.match(/SCRAPER_INGEST_SECRET:\s*\$\{\{ secrets\.SCRAPER_INGEST_SECRET \}\}/g),
    ).toHaveLength(2);
    expect(yaml).not.toMatch(/DATABASE_URL|RESEND_API_KEY|RESEND_FROM/);

    const selectedStep = yaml.slice(yaml.indexOf("- name: Run one manually selected source"));
    const selectedRun = selectedStep.match(/^\s*run:\s*(.+)$/m)?.[1] ?? "";
    expect(selectedStep).toContain("SOURCE_ID: ${{ inputs.source_id }}");
    expect(selectedRun).toContain('--source-id="$SOURCE_ID"');
    expect(selectedRun).not.toContain("${{ inputs.source_id }}");

    const setupPrefix = yaml.slice(0, yaml.indexOf("- name: Run scheduled or all-source scan"));
    expect(setupPrefix).not.toContain("secrets.APP_URL");
    expect(setupPrefix).not.toContain("secrets.SCRAPER_INGEST_SECRET");
  });
});
