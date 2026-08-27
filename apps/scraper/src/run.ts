import {
  BrowserAssignmentsSchema,
  ScrapeResultSchema,
  WorkerSummarySchema,
  isTrustedScrapeResult,
  type Diagnostic,
  type ScrapeResult,
  type SourceAssignment,
  type WorkerSummary,
} from "@job-monitor/core";
import pLimit from "p-limit";
import type { ScraperApiClient } from "./api-client";
import { BROWSER_ADAPTER_VERSION } from "./browser-adapter";

const WORKER_CONCURRENCY = 2;
const SOURCE_BUDGET_LIMIT_MS = 240_000;
const RUN_BUDGET_MS = 20 * 60_000;
const FINALIZATION_RESERVE_MS = 60_000;

export interface WorkerClock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export type RunBrowserScanInput = {
  trigger: "schedule" | "manual";
  requestedSourceId?: string;
  api: ScraperApiClient;
  scrape(source: SourceAssignment, signal: AbortSignal): Promise<ScrapeResult>;
  clock?: WorkerClock;
};

const systemClock: WorkerClock = {
  now: Date.now,
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function safeDiagnostic(
  category: Diagnostic["category"],
  message: string,
  retryable: boolean,
): Diagnostic {
  return { category, message, retryable };
}

function syntheticResult(
  source: SourceAssignment,
  clock: WorkerClock,
  startedAt: string,
  failure: Diagnostic,
): ScrapeResult {
  return ScrapeResultSchema.parse({
    sourceId: source.id,
    adapterVersion: BROWSER_ADAPTER_VERSION,
    startedAt,
    finishedAt: new Date(clock.now()).toISOString(),
    complete: false,
    emptyResultConfirmed: false,
    jobs: [],
    diagnostics: [failure],
  });
}

function validatedResult(
  source: SourceAssignment,
  value: unknown,
  clock: WorkerClock,
  startedAt: string,
): ScrapeResult {
  const parsed = ScrapeResultSchema.safeParse(value);
  if (parsed.success && parsed.data.sourceId === source.id) return parsed.data;
  return syntheticResult(
    source,
    clock,
    startedAt,
    safeDiagnostic("payload_invalid", "The browser adapter returned an invalid result.", false),
  );
}

function isRetryable(result: ScrapeResult): boolean {
  return !result.complete && result.diagnostics.some(({ retryable }) => retryable);
}

type AbortReason = "source" | "run";

type OperationOutcome<T> =
  { type: "result"; value: T } | { type: "error"; error: unknown } | { type: "abort" };

async function settleBeforeAbort<T>(
  operation: Promise<T>,
  signal: AbortSignal,
): Promise<OperationOutcome<T>> {
  if (signal.aborted) {
    void operation.catch(() => undefined);
    return { type: "abort" };
  }
  let settleAbort!: () => void;
  const aborted = new Promise<{ type: "abort" }>((resolve) => {
    settleAbort = () => resolve({ type: "abort" });
  });
  signal.addEventListener("abort", settleAbort, { once: true });
  try {
    return await Promise.race([
      operation.then(
        (value) => ({ type: "result" as const, value }),
        (error: unknown) => ({ type: "error" as const, error }),
      ),
      aborted,
    ]);
  } finally {
    signal.removeEventListener("abort", settleAbort);
  }
}

async function processSource(
  source: SourceAssignment,
  input: RunBrowserScanInput,
  clock: WorkerClock,
  runSignal: AbortSignal,
): Promise<boolean> {
  const startedAt = new Date(clock.now()).toISOString();
  const controller = new AbortController();
  let abortReason: AbortReason | null = null;
  const abort = (reason: AbortReason): void => {
    if (abortReason !== null) return;
    abortReason = reason;
    controller.abort();
  };
  const onRunAbort = (): void => abort("run");
  if (runSignal.aborted) onRunAbort();
  else runSignal.addEventListener("abort", onRunAbort, { once: true });

  const sourceTimer = clock.setTimeout(
    () => abort("source"),
    Math.min(source.budgetMs, SOURCE_BUDGET_LIMIT_MS),
  );

  try {
    if (controller.signal.aborted) return false;
    let finalResult: ScrapeResult | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const outcome = await settleBeforeAbort(
        Promise.resolve().then(() => input.scrape(source, controller.signal)),
        controller.signal,
      );
      if (outcome.type === "abort") return false;
      if (outcome.type === "error") throw outcome.error;
      finalResult = validatedResult(source, outcome.value, clock, startedAt);
      if (attempt === 0 && isRetryable(finalResult) && !controller.signal.aborted) continue;
      break;
    }
    if (finalResult === undefined || controller.signal.aborted) return false;

    const ingest = await settleBeforeAbort(
      Promise.resolve().then(() =>
        input.api.ingest(
          {
            scanRunId: source.leaseOwner,
            sourceId: source.id,
            result: finalResult,
          },
          { signal: controller.signal },
        ),
      ),
      controller.signal,
    );
    if (ingest.type !== "result" || controller.signal.aborted) return false;
    return ingest.value.accepted && isTrustedScrapeResult(finalResult);
  } finally {
    clock.clearTimeout(sourceTimer);
    runSignal.removeEventListener("abort", onRunAbort);
  }
}

export async function runBrowserScan(input: RunBrowserScanInput): Promise<WorkerSummary> {
  const clock = input.clock ?? systemClock;
  const startedMs = clock.now();
  const runController = new AbortController();
  const workController = new AbortController();
  const runTimer = clock.setTimeout(() => runController.abort(), RUN_BUDGET_MS);
  const workTimer = clock.setTimeout(
    () => workController.abort(),
    RUN_BUDGET_MS - FINALIZATION_RESERVE_MS,
  );
  const abortWorkFromRun = (): void => workController.abort(runController.signal.reason);
  runController.signal.addEventListener("abort", abortWorkFromRun, { once: true });
  let scanRunId: string | undefined;
  let workerError: unknown;
  let completionError: unknown;
  let summary: WorkerSummary = { succeeded: 0, failed: 0, durationMs: 0 };

  try {
    const create = await settleBeforeAbort(
      input.api.createRun(
        {
          trigger: input.trigger,
          ...(input.requestedSourceId === undefined
            ? {}
            : { requestedSourceId: input.requestedSourceId }),
        },
        { signal: workController.signal },
      ),
      workController.signal,
    );
    if (create.type === "abort") throw new Error("Browser worker deadline was reached");
    if (create.type === "error") throw create.error;
    const created = BrowserAssignmentsSchema.parse(create.value);
    scanRunId = created.scanRunId;
    if (created.sources.some(({ leaseOwner }) => leaseOwner !== created.scanRunId)) {
      throw new Error("Browser assignment lease owner does not match the scan run");
    }

    const limit = pLimit(WORKER_CONCURRENCY);
    const settled = await Promise.allSettled(
      created.sources.map((source) =>
        limit(() => processSource(source, input, clock, workController.signal)),
      ),
    );
    const internalFailure = settled.find(
      (outcome): outcome is PromiseRejectedResult => outcome.status === "rejected",
    );
    summary = WorkerSummarySchema.parse({
      succeeded: settled.filter((outcome) => outcome.status === "fulfilled" && outcome.value)
        .length,
      failed: settled.filter((outcome) => outcome.status === "rejected" || !outcome.value).length,
      durationMs: Math.max(0, Math.floor(clock.now() - startedMs)),
    });
    if (internalFailure !== undefined) throw internalFailure.reason;
  } catch (error) {
    workerError = error;
  } finally {
    summary = WorkerSummarySchema.parse({
      ...summary,
      durationMs: Math.max(0, Math.floor(clock.now() - startedMs)),
    });
    if (scanRunId !== undefined) {
      try {
        const completion = await settleBeforeAbort(
          input.api.complete(
            {
              scanRunId,
              finishedAt: new Date(clock.now()).toISOString(),
              workerSummary: summary,
            },
            { signal: runController.signal },
          ),
          runController.signal,
        );
        if (completion.type === "abort") {
          throw new Error("Browser completion deadline was reached");
        }
        if (completion.type === "error") throw completion.error;
      } catch (error) {
        completionError = error;
      }
    }
    clock.clearTimeout(workTimer);
    clock.clearTimeout(runTimer);
    runController.signal.removeEventListener("abort", abortWorkFromRun);
  }

  if (workerError !== undefined && completionError !== undefined) {
    throw new AggregateError(
      [workerError, completionError],
      "Browser worker and completion both failed",
    );
  }
  if (workerError !== undefined) throw workerError;
  if (completionError !== undefined) throw completionError;
  return summary;
}
