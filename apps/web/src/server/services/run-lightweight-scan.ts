import type { SourceAdapter } from "@job-monitor/adapters";
import {
  ScrapeResultSchema,
  isTrustedScrapeResult,
  scheduleKey,
  type Diagnostic,
  type IngestSummary,
  type ScrapeResult,
  type SourceConfig,
} from "@job-monitor/core";
import type { LightweightScanFence, ScanStatus, SourceStatus } from "@job-monitor/db";
import pLimit from "p-limit";
import type { AdapterRegistry } from "../adapter-registry";
import {
  nextSourceHealth,
  type HealthTransitionInput,
  type SourceHealthUpdate,
} from "./source-health";

const MAX_CONCURRENCY = 3;
const MAX_DEADLINE_MS = 240_000;
const MAX_SOURCE_LEASES = 100;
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

export type SourceScanRecord = {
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
  }): Promise<{ created: boolean; scanRunId: string; status: ScanStatus; startedAt: Date }>;
  /** Implementations apply requestedSourceId inside the atomic query and cap it at one row. */
  leaseSources(input: {
    runtime: "vercel";
    scanRunId: string;
    requestedSourceId?: string;
    limit: number;
    now: Date;
    leaseMs: number;
  }): Promise<LeasedScanSource[]>;
  markSourceAttempted(input: { fence: LightweightScanFence; attemptedAt: Date }): Promise<void>;
  /** Persists sourceScan and all job/version/event ingestion in one transaction. */
  ingestResult(input: {
    fence: LightweightScanFence;
    source: LeasedScanSource;
    result: ScrapeResult;
    observedAt: Date;
    sourceScan: SourceScanRecord;
    health: SourceHealthUpdate;
    lastSucceededAt?: Date;
    lastJobCount?: number;
  }): Promise<{ summary: IngestSummary; sourceHealthPersisted: boolean }>;
  /** Used for outcomes without ingestion and after a transactional ingestion rollback. */
  recordSourceScan(input: {
    fence: LightweightScanFence;
    sourceScan: SourceScanRecord;
  }): Promise<void>;
  updateSourceHealth(input: {
    fence: LightweightScanFence;
    health: SourceHealthUpdate;
    lastSucceededAt?: Date;
    lastJobCount?: number;
  }): Promise<void>;
  releaseSourceLease(input: { sourceId: string; scanRunId: string }): Promise<void>;
  /** Terminal counts are derived from durable leases and source scans by the persistence port. */
  completeRun(input: {
    scanRunId: string;
    status: "complete" | "partial" | "failed";
    finishedAt: Date;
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

class GlobalDeadlineError extends Error {
  constructor() {
    super("Global scan deadline reached");
    this.name = "GlobalDeadlineError";
  }
}

type HealthOutcome = HealthTransitionInput["outcome"];

type SourceOutcome = {
  success: boolean;
  result: ScrapeResult | null;
  diagnostics: Diagnostic[];
  ingestSummary: IngestSummary | null;
  sourceScanPersisted: boolean;
  sourceHealthPersisted: boolean;
  healthOutcome: HealthOutcome;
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
  return {
    category,
    message: message.slice(0, 2_000),
    retryable: isNonRetryableCategory(category) ? false : retryable,
  };
}

function normalizeDiagnostic(value: Diagnostic): Diagnostic {
  return diagnostic(value.category, value.message, value.retryable);
}

function uniqueDiagnostics(values: readonly Diagnostic[]): Diagnostic[] {
  const seen = new Set<string>();
  const output: Diagnostic[] = [];
  for (const raw of values) {
    const value = normalizeDiagnostic(raw);
    const key = `${value.category}\u0000${value.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      output.push(value);
    }
  }
  return output;
}

function errorDiagnostics(error: unknown): Diagnostic[] {
  if (error instanceof GlobalDeadlineError) {
    return [diagnostic("time_budget_exceeded", "Global scan deadline reached")];
  }
  if (error instanceof RetryableScanError) {
    return [diagnostic(error.category, "Adapter attempt failed", error.retryable)];
  }
  return [diagnostic("unexpected_error", "Unexpected scan error")];
}

function asIncomplete(
  result: ScrapeResult,
  extraDiagnostics: readonly Diagnostic[] = [],
): ScrapeResult {
  return {
    ...result,
    complete: false,
    emptyResultConfirmed: false,
    diagnostics: uniqueDiagnostics([...result.diagnostics, ...extraDiagnostics]),
  };
}

function choosePartial(
  current: ScrapeResult | null,
  candidate: ScrapeResult,
  extraDiagnostics: readonly Diagnostic[] = [],
): ScrapeResult {
  const normalizedCandidate = asIncomplete(candidate);
  if (!current) return asIncomplete(normalizedCandidate, extraDiagnostics);
  const preferred =
    normalizedCandidate.jobs.length > current.jobs.length ? normalizedCandidate : current;
  return {
    ...preferred,
    complete: false,
    emptyResultConfirmed: false,
    diagnostics: uniqueDiagnostics([
      ...current.diagnostics,
      ...normalizedCandidate.diagnostics,
      ...extraDiagnostics,
    ]),
  };
}

function healthOutcomeForResult(result: ScrapeResult, success: boolean): HealthOutcome {
  if (success) return "success";
  if (result.diagnostics.some(({ category }) => POLICY_CATEGORIES.has(category))) return "policy";
  if (result.diagnostics.some(({ category }) => category === "time_budget_exceeded")) {
    return "budget";
  }
  return "failure";
}

function jitterMs(random: number): number {
  const bounded = Number.isFinite(random) ? Math.max(0, Math.min(1, random)) : 0;
  return 250 + Math.floor(bounded * 500);
}

async function retryDelay(ports: ScanPorts, deadlineAt: number): Promise<boolean> {
  const before = ports.now().getTime();
  if (before >= deadlineAt) return false;
  const delay = Math.min(jitterMs(ports.random()), deadlineAt - before);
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
  let bestPartial: ScrapeResult | null = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    if (ports.now().getTime() >= deadlineAt) {
      if (bestPartial) return bestPartial;
      throw new GlobalDeadlineError();
    }
    try {
      const raw = await adapter.scrape(source);
      const parsed = ScrapeResultSchema.safeParse(raw);
      if (!parsed.success || parsed.data.sourceId !== source.id) {
        if (bestPartial) {
          return asIncomplete(bestPartial, [
            diagnostic("payload_invalid", "Adapter returned an invalid scrape payload"),
          ]);
        }
        return raw;
      }
      const normalized = {
        ...parsed.data,
        diagnostics: parsed.data.diagnostics.map(normalizeDiagnostic),
      };
      if (isTrustedScrapeResult(normalized)) return normalized;
      bestPartial = choosePartial(bestPartial, normalized);
      const retryable = normalized.diagnostics.some(({ retryable }) => retryable);
      const nonRetryable = normalized.diagnostics.some(({ category }) =>
        isNonRetryableCategory(category),
      );
      if (attempt === 2 || !retryable || nonRetryable) return bestPartial;
      if (!(await retryDelay(ports, deadlineAt))) return bestPartial;
    } catch (error) {
      if (bestPartial) return asIncomplete(bestPartial, errorDiagnostics(error));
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
  const diagnostics = errorDiagnostics(error);
  const category = diagnostics[0]?.category;
  return {
    success: false,
    result: null,
    diagnostics,
    ingestSummary: null,
    sourceScanPersisted: false,
    sourceHealthPersisted: false,
    healthOutcome:
      error instanceof GlobalDeadlineError
        ? "neutral"
        : category && POLICY_CATEGORIES.has(category)
          ? "policy"
          : category === "time_budget_exceeded"
            ? "budget"
            : "failure",
  };
}

function sourceHealth(source: LeasedScanSource, outcome: HealthOutcome): SourceHealthUpdate {
  return nextSourceHealth({
    currentStatus: source.status,
    consecutiveFailures: source.consecutiveFailures,
    consecutiveBudgetFailures: source.consecutiveBudgetFailures,
    outcome,
  });
}

function sourceScanRecord(
  source: LeasedScanSource,
  scanRunId: string,
  startedAt: Date,
  finishedAt: Date,
  outcome: SourceOutcome,
  health: SourceHealthUpdate,
): SourceScanRecord {
  return {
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
  };
}

async function collectSourceOutcome(
  source: LeasedScanSource,
  scanRunId: string,
  ports: ScanPorts,
  startedAt: Date,
  deadlineAt: number,
): Promise<SourceOutcome> {
  if (ports.now().getTime() >= deadlineAt) return terminalFailure(new GlobalDeadlineError());

  try {
    const fence = { scanRunId, sourceId: source.id };
    await ports.markSourceAttempted({ fence, attemptedAt: ports.now() });
    const adapter = ports.adapters.get(source.adapterType);
    if (!adapter) {
      return {
        success: false,
        result: null,
        diagnostics: [
          diagnostic("markup_changed", `No adapter is registered for ${source.adapterType}`),
        ],
        ingestSummary: null,
        sourceScanPersisted: false,
        sourceHealthPersisted: false,
        healthOutcome: "failure",
      };
    }

    const rawResult = await scrapeWithRetry(adapter, source, ports, deadlineAt);
    const parsed = ScrapeResultSchema.safeParse(rawResult);
    if (!parsed.success || parsed.data.sourceId !== source.id) {
      return {
        success: false,
        result: null,
        diagnostics: [diagnostic("payload_invalid", "Adapter returned an invalid scrape payload")],
        ingestSummary: null,
        sourceScanPersisted: false,
        sourceHealthPersisted: false,
        healthOutcome: "failure",
      };
    }

    const normalized = {
      ...parsed.data,
      diagnostics: parsed.data.diagnostics.map(normalizeDiagnostic),
    };
    const trusted = isTrustedScrapeResult(normalized);
    const ingestibleResult = trusted ? normalized : asIncomplete(normalized);
    const healthOutcome = healthOutcomeForResult(ingestibleResult, trusted);
    const prepared: SourceOutcome = {
      success: trusted,
      result: ingestibleResult,
      diagnostics: ingestibleResult.diagnostics,
      ingestSummary: null,
      sourceScanPersisted: false,
      sourceHealthPersisted: false,
      healthOutcome,
    };
    const finishedAt = ports.now();
    try {
      const health = sourceHealth(source, healthOutcome);
      const persisted = await ports.ingestResult({
        fence,
        source,
        result: ingestibleResult,
        observedAt: finishedAt,
        sourceScan: sourceScanRecord(source, scanRunId, startedAt, finishedAt, prepared, health),
        health,
        ...(prepared.success
          ? { lastSucceededAt: finishedAt, lastJobCount: ingestibleResult.jobs.length }
          : {}),
      });
      return {
        ...prepared,
        ingestSummary: persisted.summary,
        sourceScanPersisted: true,
        sourceHealthPersisted: persisted.sourceHealthPersisted,
      };
    } catch (error) {
      return {
        ...prepared,
        success: false,
        diagnostics: uniqueDiagnostics([...prepared.diagnostics, ...errorDiagnostics(error)]),
        healthOutcome: "failure",
      };
    }
  } catch (error) {
    return terminalFailure(error);
  }
}

async function scanOneSource(
  source: LeasedScanSource,
  scanRunId: string,
  ports: ScanPorts,
  deadlineAt: number,
  fallbackTime: Date,
): Promise<SourceOutcome> {
  const startedAt = safeNow(ports, fallbackTime);
  let outcome: SourceOutcome;
  try {
    outcome = await collectSourceOutcome(source, scanRunId, ports, startedAt, deadlineAt);
  } catch (error) {
    outcome = terminalFailure(error);
  }
  let persistenceFailed = false;
  const fence = { scanRunId, sourceId: source.id };
  try {
    const finishedAt = safeNow(ports, fallbackTime);
    const health = sourceHealth(source, outcome.healthOutcome);
    if (!outcome.sourceScanPersisted) {
      try {
        await ports.recordSourceScan({
          fence,
          sourceScan: sourceScanRecord(source, scanRunId, startedAt, finishedAt, outcome, health),
        });
      } catch {
        persistenceFailed = true;
      }
    }
    if (!outcome.sourceHealthPersisted) {
      try {
        await ports.updateSourceHealth({
          fence,
          health: persistenceFailed ? sourceHealth(source, "failure") : health,
          ...(outcome.success && !persistenceFailed
            ? { lastSucceededAt: finishedAt, lastJobCount: outcome.result?.jobs.length ?? 0 }
            : {}),
        });
      } catch {
        persistenceFailed = true;
      }
    }
  } finally {
    try {
      await ports.releaseSourceLease({ sourceId: source.id, scanRunId });
    } catch {
      // Lease release is cleanup only. Durable source outcomes remain authoritative.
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

function emptySummary(scanRunId: string, skipped: boolean): ScanSummary {
  return {
    scanRunId,
    skipped,
    sourcesSucceeded: 0,
    sourcesFailed: 0,
    newApplyNowJobIds: [],
    newGoalJobIds: [],
  };
}

function safeNow(ports: ScanPorts, fallback: Date): Date {
  try {
    return ports.now();
  } catch {
    return fallback;
  }
}

async function bestEffortFailRun(
  ports: ScanPorts,
  scanRunId: string,
  fallbackTime: Date,
): Promise<void> {
  try {
    await ports.completeRun({
      scanRunId,
      status: "failed",
      finishedAt: safeNow(ports, fallbackTime),
      summary: {
        sourcesSucceeded: 0,
        sourcesFailed: 0,
        newApplyNowJobIds: [],
        newGoalJobIds: [],
      },
    });
  } catch {
    // The original failure remains authoritative; a later maintenance pass can recover this run.
  }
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
    if (
      created.status === "running" &&
      safeNow(input.ports, input.now).getTime() >= created.startedAt.getTime() + limits.deadlineMs
    ) {
      await bestEffortFailRun(input.ports, created.scanRunId, input.now);
    }
    return emptySummary(created.scanRunId, true);
  }

  try {
    const leased = await input.ports.leaseSources({
      runtime: "vercel",
      scanRunId: created.scanRunId,
      ...(input.requestedSourceId ? { requestedSourceId: input.requestedSourceId } : {}),
      limit: MAX_SOURCE_LEASES,
      now: input.now,
      leaseMs: SOURCE_LEASE_MS,
    });
    const deadlineAt = input.now.getTime() + limits.deadlineMs;
    const limit = pLimit(limits.concurrency);
    const settled = await Promise.allSettled(
      leased.map((leasedSource) =>
        limit(() =>
          scanOneSource(leasedSource, created.scanRunId, input.ports, deadlineAt, input.now),
        ),
      ),
    );
    const rejected = settled.find((entry) => entry.status === "rejected");
    if (rejected?.status === "rejected") throw rejected.reason;
    const outcomes = settled
      .filter(
        (entry): entry is PromiseFulfilledResult<SourceOutcome> => entry.status === "fulfilled",
      )
      .map(({ value }) => value);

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
      summary,
    });
    return { scanRunId: created.scanRunId, skipped: false, ...summary };
  } catch (error) {
    await bestEffortFailRun(input.ports, created.scanRunId, input.now);
    throw error;
  }
}
