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

async function processSource(
  source: SourceAssignment,
  input: RunBrowserScanInput,
  clock: WorkerClock,
  runSignal: AbortSignal,
): Promise<boolean> {
  const startedAt = new Date(clock.now()).toISOString();
  const controller = new AbortController();
  let abortReason: AbortReason | null = null;
  let settleAbort!: (reason: AbortReason) => void;
  const aborted = new Promise<AbortReason>((resolve) => {
    settleAbort = resolve;
  });
  const abort = (reason: AbortReason): void => {
    if (abortReason !== null) return;
    abortReason = reason;
    controller.abort();
    settleAbort(reason);
  };
  const onRunAbort = (): void => abort("run");
  if (runSignal.aborted) onRunAbort();
  else runSignal.addEventListener("abort", onRunAbort, { once: true });

  const sourceTimer = clock.setTimeout(
    () => abort("source"),
    Math.min(source.budgetMs, SOURCE_BUDGET_LIMIT_MS),
  );

  let finalResult: ScrapeResult;
  try {
    if (abortReason !== null) {
      finalResult = syntheticResult(
        source,
        clock,
        startedAt,
        safeDiagnostic("time_budget_exceeded", "The browser run deadline was reached.", false),
      );
    } else {
      finalResult = syntheticResult(
        source,
        clock,
        startedAt,
        safeDiagnostic("unexpected_error", "The browser adapter failed unexpectedly.", true),
      );
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const scrape = Promise.resolve()
          .then(() => input.scrape(source, controller.signal))
          .then(
            (value) => ({ type: "result" as const, value }),
            () => ({ type: "error" as const }),
          );
        const outcome = await Promise.race([
          scrape,
          aborted.then((reason) => ({ type: "abort" as const, reason })),
        ]);

        if (outcome.type === "abort") {
          finalResult = syntheticResult(
            source,
            clock,
            startedAt,
            safeDiagnostic(
              "time_budget_exceeded",
              outcome.reason === "run"
                ? "The browser run deadline was reached."
                : "The browser source exceeded its four-minute budget.",
              false,
            ),
          );
          break;
        }

        finalResult =
          outcome.type === "result"
            ? validatedResult(source, outcome.value, clock, startedAt)
            : syntheticResult(
                source,
                clock,
                startedAt,
                safeDiagnostic(
                  "unexpected_error",
                  "The browser adapter failed unexpectedly.",
                  true,
                ),
              );
        if (attempt === 0 && isRetryable(finalResult) && !runSignal.aborted) continue;
        break;
      }
    }
  } finally {
    clock.clearTimeout(sourceTimer);
    runSignal.removeEventListener("abort", onRunAbort);
  }

  try {
    const response = await input.api.ingest({
      scanRunId: source.leaseOwner,
      sourceId: source.id,
      result: finalResult,
    });
    return response.accepted && isTrustedScrapeResult(finalResult);
  } catch {
    return false;
  }
}

export async function runBrowserScan(input: RunBrowserScanInput): Promise<WorkerSummary> {
  const clock = input.clock ?? systemClock;
  const startedMs = clock.now();
  const runController = new AbortController();
  const runTimer = clock.setTimeout(() => runController.abort(), RUN_BUDGET_MS);
  let scanRunId: string | undefined;
  let workerError: unknown;
  let completionError: unknown;
  let summary: WorkerSummary = { succeeded: 0, failed: 0, durationMs: 0 };

  try {
    const created = BrowserAssignmentsSchema.parse(
      await input.api.createRun({
        trigger: input.trigger,
        ...(input.requestedSourceId === undefined
          ? {}
          : { requestedSourceId: input.requestedSourceId }),
      }),
    );
    scanRunId = created.scanRunId;
    if (created.sources.some(({ leaseOwner }) => leaseOwner !== created.scanRunId)) {
      throw new Error("Browser assignment lease owner does not match the scan run");
    }

    const limit = pLimit(WORKER_CONCURRENCY);
    const settled = await Promise.allSettled(
      created.sources.map((source) =>
        limit(() => processSource(source, input, clock, runController.signal)),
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
    clock.clearTimeout(runTimer);
    summary = WorkerSummarySchema.parse({
      ...summary,
      durationMs: Math.max(0, Math.floor(clock.now() - startedMs)),
    });
    if (scanRunId !== undefined) {
      try {
        await input.api.complete({
          scanRunId,
          finishedAt: new Date(clock.now()).toISOString(),
          workerSummary: summary,
        });
      } catch (error) {
        completionError = error;
      }
    }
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
