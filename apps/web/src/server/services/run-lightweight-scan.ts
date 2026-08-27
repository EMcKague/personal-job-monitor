import type { SourceAdapter } from "@job-monitor/adapters";
import {
  ScrapeResultSchema,
  scheduleKey,
  type Diagnostic,
  type IngestSummary,
  type ScrapeResult,
  type SourceConfig,
} from "@job-monitor/core";
import type { SourceStatus } from "@job-monitor/db";
import pLimit from "p-limit";
import type { AdapterRegistry } from "../adapter-registry";
import { nextSourceHealth, type SourceHealthUpdate } from "./source-health";

const MAX_CONCURRENCY = 3;
const MAX_DEADLINE_MS = 240_000;
const SOURCE_LEASE_MS = 300_000;

type ScheduledScanInput = {
  trigger: "schedule";
  slot: "morning-scan" | "evening-scan";
};

type ManualScanInput = {
  trigger: "manual";
  slot: "manual";
};

export type LeasedScanSource = SourceConfig & {
  status: SourceStatus;
  consecutiveFailures: number;
  consecutiveBudgetFailures: number;
};

export type ScanPorts = {
  adapters: AdapterRegistry;
  now(): Date;
  random(): number;
  randomId(): string;
  sleep(ms: number): Promise<void>;
  createRun(input: {
    idempotencyKey: string;
    runtime: "vercel";
    trigger: "schedule" | "manual";
    slot: "morning-scan" | "evening-scan" | "manual";
    localDate: string | null;
    startedAt: Date;
  }): Promise<{ created: boolean; scanRunId: string }>;
  /** Implementations must apply requestedSourceId inside the atomic lease query when supplied. */
  leaseSources(input: {
    runtime: "vercel";
    scanRunId: string;
    requestedSourceId?: string;
    now: Date;
    leaseMs: number;
  }): Promise<LeasedScanSource[]>;
  markSourceAttempted(input: { sourceId: string; attemptedAt: Date }): Promise<void>;
  ingestResult(input: {
    scanRunId: string;
    source: LeasedScanSource;
    result: ScrapeResult;
    observedAt: Date;
  }): Promise<IngestSummary>;
  recordSourceScan(input: {
    scanRunId: string;
    sourceId: string;
    adapterType: string;
    startedAt: Date;
    finishedAt: Date;
    durationMs: number;
    observedCount: number;
    complete: boolean;
    status: SourceStatus;
    diagnostics: Diagnostic[];
  }): Promise<void>;
  updateSourceHealth(input: {
    sourceId: string;
    health: SourceHealthUpdate;
    lastSucceededAt?: Date;
    lastJobCount?: number;
  }): Promise<void>;
  releaseSourceLease(input: { sourceId: string; scanRunId: string }): Promise<void>;
  completeRun(input: {
    scanRunId: string;
    status: "complete" | "partial" | "failed";
    finishedAt: Date;
    completedSources: number;
    summary: Omit<ScanSummary, "scanRunId" | "skipped">;
  }): Promise<void>;
};

export type RunLightweightScanInput = (ScheduledScanInput | ManualScanInput) & {
  requestedSourceId?: string;
  now: Date;
  deadlineMs: number;
  concurrency: number;
  ports: ScanPorts;
};

export type ScanSummary = {
  scanRunId: string;
  skipped: boolean;
  sourcesSucceeded: number;
  sourcesFailed: number;
  newApplyNowJobIds: string[];
  newGoalJobIds: string[];
};

export class RetryableScanError extends Error {
  readonly retryable = true;

  constructor(
    message: string,
    readonly category: Diagnostic["category"],
  ) {
    super(message);
    this.name = "RetryableScanError";
  }
}

type SourceOutcome = {
  success: boolean;
  result: ScrapeResult | null;
  diagnostics: Diagnostic[];
  ingestSummary: IngestSummary | null;
};

const POLICY_CATEGORIES = new Set<Diagnostic["category"]>([
  "browser_blocked",
  "captcha_detected",
  "policy_disallowed",
]);

function isNonRetryableCategory(category: Diagnostic["category"]): boolean {
  return POLICY_CATEGORIES.has(category) || category === "time_budget_exceeded";
}

function localDateFromKey(key: string): string {
  return key.slice(key.indexOf(":") + 1);
}

function validateLimits(input: RunLightweightScanInput): {
  concurrency: number;
  deadlineMs: number;
} {
  if (!Number.isInteger(input.concurrency) || input.concurrency <= 0) {
    throw new Error("concurrency must be a positive integer");
  }
  if (!Number.isFinite(input.deadlineMs) || input.deadlineMs <= 0) {
    throw new Error("deadlineMs must be a positive finite number");
  }
  return {
    concurrency: Math.min(input.concurrency, MAX_CONCURRENCY),
    deadlineMs: Math.min(input.deadlineMs, MAX_DEADLINE_MS),
  };
}

function diagnostic(
  category: Diagnostic["category"],
  message: string,
  retryable = false,
): Diagnostic {
  return { category, message: message.slice(0, 2_000), retryable };
}

function classifyHealthOutcome(outcome: SourceOutcome) {
  if (outcome.success) return "success" as const;
  if (outcome.diagnostics.some(({ category }) => POLICY_CATEGORIES.has(category))) {
    return "policy" as const;
  }
  if (outcome.diagnostics.some(({ category }) => category === "time_budget_exceeded")) {
    return "budget" as const;
  }
  return "failure" as const;
}

function isNonRetryableOutcome(result: ScrapeResult): boolean {
  return result.diagnostics.some(({ category }) => isNonRetryableCategory(category));
}

function shouldRetryResult(result: ScrapeResult): boolean {
  return (
    !result.complete &&
    !isNonRetryableOutcome(result) &&
    result.diagnostics.some(({ retryable }) => retryable)
  );
}

function jitterMs(random: number): number {
  const bounded = Math.max(0, Math.min(1, random));
  return 250 + Math.floor(bounded * 500);
}

async function retryDelay(ports: ScanPorts, deadlineAt: number): Promise<boolean> {
  if (ports.now().getTime() >= deadlineAt) return false;
  const delay = Math.min(jitterMs(ports.random()), deadlineAt - ports.now().getTime());
  if (delay <= 0) return false;
  await ports.sleep(delay);
  return ports.now().getTime() < deadlineAt;
}

async function scrapeWithRetry(
  adapter: SourceAdapter,
  source: LeasedScanSource,
  ports: ScanPorts,
  deadlineAt: number,
): Promise<unknown> {
  let usefulPartial: ScrapeResult | null = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const value = await adapter.scrape(source);
      const parsed = ScrapeResultSchema.safeParse(value);
      if (!parsed.success || attempt === 2 || !shouldRetryResult(parsed.data)) return value;
      usefulPartial = parsed.data;
      if (!(await retryDelay(ports, deadlineAt))) return value;
    } catch (error) {
      if (usefulPartial) {
        return {
          ...usefulPartial,
          diagnostics: [...usefulPartial.diagnostics, ...terminalFailure(error).diagnostics],
        };
      }
      if (
        !(error instanceof RetryableScanError) ||
        isNonRetryableCategory(error.category) ||
        attempt === 2
      ) {
        throw error;
      }
      if (!(await retryDelay(ports, deadlineAt))) throw error;
    }
  }
  throw new Error("unreachable retry state");
}

function terminalFailure(error: unknown): SourceOutcome {
  if (error instanceof RetryableScanError) {
    return {
      success: false,
      result: null,
      diagnostics: [diagnostic(error.category, error.message, true)],
      ingestSummary: null,
    };
  }
  return {
    success: false,
    result: null,
    diagnostics: [
      diagnostic(
        "unexpected_error",
        error instanceof Error ? error.message : "Unexpected scan error",
      ),
    ],
    ingestSummary: null,
  };
}

async function collectSourceOutcome(
  source: LeasedScanSource,
  scanRunId: string,
  ports: ScanPorts,
  deadlineAt: number,
): Promise<SourceOutcome> {
  if (ports.now().getTime() >= deadlineAt) {
    return {
      success: false,
      result: null,
      diagnostics: [
        diagnostic("time_budget_exceeded", "Source work did not begin before the scan deadline"),
      ],
      ingestSummary: null,
    };
  }

  try {
    await ports.markSourceAttempted({ sourceId: source.id, attemptedAt: ports.now() });
    const adapter = ports.adapters.get(source.adapterType);
    if (!adapter) {
      return {
        success: false,
        result: null,
        diagnostics: [
          diagnostic("markup_changed", `No adapter is registered for ${source.adapterType}`),
        ],
        ingestSummary: null,
      };
    }

    const rawResult = await scrapeWithRetry(adapter, source, ports, deadlineAt);
    const parsed = ScrapeResultSchema.safeParse(rawResult);
    if (!parsed.success) {
      return {
        success: false,
        result: null,
        diagnostics: [diagnostic("payload_invalid", "Adapter returned an invalid scrape payload")],
        ingestSummary: null,
      };
    }
    if (parsed.data.sourceId !== source.id) {
      return {
        success: false,
        result: null,
        diagnostics: [diagnostic("payload_invalid", "Adapter returned a mismatched source id")],
        ingestSummary: null,
      };
    }

    const ingestibleResult = isNonRetryableOutcome(parsed.data)
      ? { ...parsed.data, complete: false as const, emptyResultConfirmed: false }
      : parsed.data;
    let summary: IngestSummary;
    try {
      summary = await ports.ingestResult({
        scanRunId,
        source,
        result: ingestibleResult,
        observedAt: ports.now(),
      });
    } catch (error) {
      const failure = terminalFailure(error);
      return {
        success: false,
        result: ingestibleResult,
        diagnostics: [...parsed.data.diagnostics, ...failure.diagnostics],
        ingestSummary: null,
      };
    }
    return {
      success: ingestibleResult.complete,
      result: ingestibleResult,
      diagnostics: ingestibleResult.diagnostics,
      ingestSummary: summary,
    };
  } catch (error) {
    return terminalFailure(error);
  }
}

async function scanOneSource(
  source: LeasedScanSource,
  scanRunId: string,
  ports: ScanPorts,
  deadlineAt: number,
): Promise<SourceOutcome> {
  const startedAt = ports.now();
  let outcome = await collectSourceOutcome(source, scanRunId, ports, deadlineAt);
  let persistenceFailed = false;
  try {
    const finishedAt = ports.now();
    const health = nextSourceHealth({
      currentStatus: source.status,
      consecutiveFailures: source.consecutiveFailures,
      consecutiveBudgetFailures: source.consecutiveBudgetFailures,
      outcome: classifyHealthOutcome(outcome),
    });
    try {
      await ports.recordSourceScan({
        scanRunId,
        sourceId: source.id,
        adapterType: source.adapterType,
        startedAt,
        finishedAt,
        durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
        observedCount: outcome.result?.jobs.length ?? 0,
        complete: outcome.success,
        status: health.status,
        diagnostics: outcome.diagnostics,
      });
    } catch {
      persistenceFailed = true;
    }
    try {
      await ports.updateSourceHealth({
        sourceId: source.id,
        health: persistenceFailed
          ? nextSourceHealth({
              currentStatus: source.status,
              consecutiveFailures: source.consecutiveFailures,
              consecutiveBudgetFailures: source.consecutiveBudgetFailures,
              outcome: "failure",
            })
          : health,
        ...(outcome.success && !persistenceFailed
          ? { lastSucceededAt: finishedAt, lastJobCount: outcome.result?.jobs.length ?? 0 }
          : {}),
      });
    } catch {
      persistenceFailed = true;
    }
  } finally {
    try {
      await ports.releaseSourceLease({ sourceId: source.id, scanRunId });
    } catch {
      persistenceFailed = true;
    }
  }

  if (persistenceFailed) outcome = { ...outcome, success: false };
  return outcome;
}

function runStatus(succeeded: number, failed: number): "complete" | "partial" | "failed" {
  if (failed === 0) return "complete";
  if (succeeded === 0) return "failed";
  return "partial";
}

export async function runLightweightScan(input: RunLightweightScanInput): Promise<ScanSummary> {
  const limits = validateLimits(input);
  const scheduledKey =
    input.trigger === "schedule" ? scheduleKey(input.slot, input.now) : undefined;
  const idempotencyKey = scheduledKey ?? `manual:${input.ports.randomId()}`;
  const created = await input.ports.createRun({
    idempotencyKey,
    runtime: "vercel",
    trigger: input.trigger,
    slot: input.slot,
    localDate: scheduledKey ? localDateFromKey(scheduledKey) : null,
    startedAt: input.now,
  });
  if (!created.created) {
    return {
      scanRunId: created.scanRunId,
      skipped: true,
      sourcesSucceeded: 0,
      sourcesFailed: 0,
      newApplyNowJobIds: [],
      newGoalJobIds: [],
    };
  }

  const leaseInput = {
    runtime: "vercel" as const,
    scanRunId: created.scanRunId,
    ...(input.requestedSourceId ? { requestedSourceId: input.requestedSourceId } : {}),
    now: input.now,
    leaseMs: SOURCE_LEASE_MS,
  };
  const leased = await input.ports.leaseSources(leaseInput);
  const deadlineAt = input.now.getTime() + limits.deadlineMs;
  const limit = pLimit(limits.concurrency);
  const outcomes = await Promise.all(
    leased.map((leasedSource) =>
      limit(() => scanOneSource(leasedSource, created.scanRunId, input.ports, deadlineAt)),
    ),
  );

  const applyNow = new Set<string>();
  const goal = new Set<string>();
  let sourcesSucceeded = 0;
  for (const outcome of outcomes) {
    if (outcome.success) sourcesSucceeded += 1;
    for (const id of outcome.ingestSummary?.newApplyNowJobIds ?? []) applyNow.add(id);
    for (const id of outcome.ingestSummary?.newGoalJobIds ?? []) goal.add(id);
  }
  const sourcesFailed = outcomes.length - sourcesSucceeded;
  const summary = {
    sourcesSucceeded,
    sourcesFailed,
    newApplyNowJobIds: [...applyNow],
    newGoalJobIds: [...goal],
  };
  await input.ports.completeRun({
    scanRunId: created.scanRunId,
    status: runStatus(sourcesSucceeded, sourcesFailed),
    finishedAt: input.ports.now(),
    completedSources: outcomes.length,
    summary,
  });
  return { scanRunId: created.scanRunId, skipped: false, ...summary };
}
