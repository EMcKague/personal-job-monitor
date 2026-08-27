import {
  BrowserAssignmentsSchema,
  BrowserCompleteRequestSchema,
  BrowserCompleteResponseSchema,
  BrowserIngestRequestSchema,
  BrowserIngestResponseSchema,
  BrowserSourcesRequestSchema,
  isDenverSlot,
  isTrustedScrapeResult,
  scheduleKey,
  type Diagnostic,
  type IngestSummary,
  type ScrapeResult,
  type SourceAssignment,
} from "@job-monitor/core";
import {
  BrowserIngestionConflictError,
  type CreateScanRunInput,
  type IngestScrapeResultWithSourceScanInput,
  type RecordSourceScanInput,
  type ScanRun,
  type Source,
  type SourceWithCompany,
  type UpdateSourceInput,
} from "@job-monitor/db";
import type { OutboxProcessSummary } from "../services/notifications";
import type { ScanSummary } from "../services/run-lightweight-scan";
import { nextSourceHealth, type SourceHealthUpdate } from "../services/source-health";
import { requireBearer } from "./authorization";
import {
  InvalidRequestError,
  RequestConflictError,
  jsonResponse,
  safeErrorResponse,
} from "./responses";

const SMALL_BODY_LIMIT = 64 * 1024;
const INGEST_BODY_LIMIT = 10 * 1024 * 1024;
const SOURCE_LIMIT = 100;
const SOURCE_LEASE_MS = 300_000;
const BROWSER_BUDGET_MS = 240_000;

type SafeSchema<T> = {
  safeParse(input: unknown): { success: true; data: T } | { success: false };
};

async function parseBody<T>(request: Request, schema: SafeSchema<T>, limit: number): Promise<T> {
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null) {
    const length = Number(declaredLength);
    if (!Number.isSafeInteger(length) || length < 0 || length > limit) {
      throw new InvalidRequestError();
    }
  }

  let text: string;
  try {
    text = await request.text();
  } catch {
    throw new InvalidRequestError();
  }
  if (new TextEncoder().encode(text).byteLength > limit) throw new InvalidRequestError();

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new InvalidRequestError();
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new InvalidRequestError();
  return parsed.data;
}

async function routeResponse(action: () => Promise<Response>): Promise<Response> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof BrowserIngestionConflictError) {
      return safeErrorResponse(new RequestConflictError());
    }
    return safeErrorResponse(error);
  }
}

type CreateScanRun = (input: CreateScanRunInput) => Promise<{ created: boolean; run: ScanRun }>;

type LeaseSources = (input: {
  runtime: "github_actions";
  scanRunId: string;
  requestedSourceId?: string;
  limit: number;
  now: Date;
  leaseMs: number;
}) => Promise<SourceWithCompany[]>;

export type ScraperSourcesDependencies = {
  secret: string;
  now(): Date;
  randomId(): string;
  createScanRun: CreateScanRun;
  leaseSources: LeaseSources;
};

function activeScanSlot(now: Date): "morning-scan" | "evening-scan" | null {
  if (isDenverSlot(now, 6)) return "morning-scan";
  if (isDenverSlot(now, 17)) return "evening-scan";
  return null;
}

function localDate(key: string): string {
  return key.slice(key.lastIndexOf(":") + 1);
}

function assignment(row: SourceWithCompany, scanRunId: string): SourceAssignment {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    adapterType: row.adapterType,
    adapterConfig: row.adapterConfig,
    leaseOwner: scanRunId,
    budgetMs: BROWSER_BUDGET_MS,
  };
}

export function createScraperSourcesHandler(dependencies: ScraperSourcesDependencies) {
  return (request: Request): Promise<Response> =>
    routeResponse(async () => {
      requireBearer(request, dependencies.secret);
      const body = await parseBody(request, BrowserSourcesRequestSchema, SMALL_BODY_LIMIT);
      const now = dependencies.now();
      const slot = body.trigger === "manual" ? "manual" : activeScanSlot(now);
      if (slot === null) throw new RequestConflictError();
      const scheduledKey = slot === "manual" ? null : scheduleKey(slot, now);
      const idempotencyKey =
        scheduledKey === null
          ? `browser:manual:${dependencies.randomId()}`
          : `browser:${scheduledKey}`;
      const created = await dependencies.createScanRun({
        idempotencyKey,
        runtime: "github_actions",
        trigger: body.trigger,
        slot,
        localDate: scheduledKey === null ? null : localDate(scheduledKey),
        startedAt: now,
        expectedSources: 0,
      });
      if (created.run.runtime !== "github_actions") throw new RequestConflictError();
      const leased = await dependencies.leaseSources({
        runtime: "github_actions",
        scanRunId: created.run.id,
        ...(body.requestedSourceId === undefined
          ? {}
          : { requestedSourceId: body.requestedSourceId }),
        limit: SOURCE_LIMIT,
        now,
        leaseMs: SOURCE_LEASE_MS,
      });
      const response = BrowserAssignmentsSchema.parse({
        scanRunId: created.run.id,
        sources: leased
          .filter(({ leaseOwner }) => leaseOwner === created.run.id)
          .map((row) => assignment(row, created.run.id)),
      });
      return jsonResponse(response);
    });
}

type BrowserIngestResult = (
  input: IngestScrapeResultWithSourceScanInput,
) => Promise<{ sourceScan: { id: string }; summary: IngestSummary }>;

export type ScraperIngestDependencies = {
  secret: string;
  now(): Date;
  findSource(id: string): Promise<SourceWithCompany | null>;
  ingestBrowserResult: BrowserIngestResult;
  recordSourceScan(input: RecordSourceScanInput): Promise<{ id: string }>;
  updateSource(id: string, patch: UpdateSourceInput): Promise<Source>;
  releaseSourceLease(sourceId: string, owner: string): Promise<void>;
};

type HealthOutcome = "success" | "failure" | "policy" | "budget";

const policyDiagnostics = new Set<Diagnostic["category"]>([
  "browser_blocked",
  "captcha_detected",
  "policy_disallowed",
]);

function healthOutcome(result: ScrapeResult, trusted: boolean): HealthOutcome {
  if (trusted) return "success";
  if (result.diagnostics.some(({ category }) => policyDiagnostics.has(category))) return "policy";
  if (result.diagnostics.some(({ category }) => category === "time_budget_exceeded")) {
    return "budget";
  }
  return "failure";
}

function nextHealth(source: SourceWithCompany, outcome: HealthOutcome): SourceHealthUpdate {
  return nextSourceHealth({
    currentStatus: source.status,
    consecutiveFailures: source.consecutiveFailures,
    consecutiveBudgetFailures: source.consecutiveBudgetFailures,
    outcome,
  });
}

function sourceScan(
  scanRunId: string,
  source: SourceWithCompany,
  result: ScrapeResult,
  trusted: boolean,
  health: SourceHealthUpdate,
  diagnostics: Diagnostic[] = result.diagnostics,
): RecordSourceScanInput {
  const startedAt = new Date(result.startedAt);
  const finishedAt = new Date(result.finishedAt);
  return {
    scanRunId,
    sourceId: source.id,
    adapterType: source.adapterType,
    startedAt,
    finishedAt,
    durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
    observedCount: result.jobs.length,
    complete: trusted,
    status: health.status,
    diagnostics,
  };
}

function healthPatch(
  result: ScrapeResult,
  now: Date,
  trusted: boolean,
  health: SourceHealthUpdate,
): UpdateSourceInput {
  return {
    status: health.status,
    consecutiveFailures: health.consecutiveFailures,
    consecutiveBudgetFailures: health.consecutiveBudgetFailures,
    lastAttemptedAt: new Date(result.startedAt),
    ...(trusted ? { lastSucceededAt: now, lastJobCount: result.jobs.length } : {}),
  };
}

async function bestEffortFailedBrowserOutcome(
  dependencies: ScraperIngestDependencies,
  input: { scanRunId: string; source: SourceWithCompany; result: ScrapeResult; now: Date },
): Promise<void> {
  const health = nextHealth(input.source, "failure");
  const diagnostics: Diagnostic[] = [
    ...input.result.diagnostics,
    {
      category: "unexpected_error",
      message: "Browser ingestion failed",
      retryable: true,
    },
  ];
  try {
    await dependencies.recordSourceScan(
      sourceScan(input.scanRunId, input.source, input.result, false, health, diagnostics),
    );
  } catch {
    // The original ingestion error remains authoritative; continue terminal cleanup.
  }
  try {
    await dependencies.updateSource(
      input.source.id,
      healthPatch(input.result, input.now, false, health),
    );
  } catch {
    // Owner-fenced lease release must still be attempted.
  }
  try {
    await dependencies.releaseSourceLease(input.source.id, input.scanRunId);
  } catch {
    // The original ingestion error remains authoritative.
  }
}

export function createScraperIngestHandler(dependencies: ScraperIngestDependencies) {
  return (request: Request): Promise<Response> =>
    routeResponse(async () => {
      requireBearer(request, dependencies.secret);
      const body = await parseBody(request, BrowserIngestRequestSchema, INGEST_BODY_LIMIT);
      if (body.result.sourceId !== body.sourceId) throw new InvalidRequestError();
      const source = await dependencies.findSource(body.sourceId);
      if (!source) throw new RequestConflictError();
      const now = dependencies.now();
      const trusted = isTrustedScrapeResult(body.result);
      const health = nextHealth(source, healthOutcome(body.result, trusted));
      const scan = sourceScan(body.scanRunId, source, body.result, trusted, health);

      let ingested: Awaited<ReturnType<BrowserIngestResult>>;
      try {
        ingested = await dependencies.ingestBrowserResult({
          scanRunId: body.scanRunId,
          source,
          result: body.result,
          observedAt: now,
          sourceScan: {
            adapterType: scan.adapterType,
            startedAt: scan.startedAt,
            finishedAt: scan.finishedAt,
            durationMs: scan.durationMs,
            observedCount: scan.observedCount,
            complete: scan.complete,
            status: scan.status,
            diagnostics: scan.diagnostics,
          },
        });
      } catch (error) {
        if (error instanceof BrowserIngestionConflictError) throw error;
        await bestEffortFailedBrowserOutcome(dependencies, {
          scanRunId: body.scanRunId,
          source,
          result: body.result,
          now,
        });
        throw error;
      }

      let cleanupError: unknown;
      try {
        await dependencies.updateSource(source.id, healthPatch(body.result, now, trusted, health));
      } catch (error) {
        cleanupError = error;
      }
      try {
        await dependencies.releaseSourceLease(source.id, body.scanRunId);
      } catch (error) {
        cleanupError ??= error;
      }
      if (cleanupError !== undefined) throw cleanupError;

      return jsonResponse(
        BrowserIngestResponseSchema.parse({ accepted: true, summary: ingested.summary }),
      );
    });
}

export type ScraperCompleteDependencies = {
  secret: string;
  now(): Date;
  completeScanRun(input: {
    scanRunId: string;
    finishedAt: Date;
  }): Promise<{ finalized: boolean; run: ScanRun }>;
  finalizeImmediateBatch(scanRunId: string): Promise<void>;
  hasImmediateNotification(scanRunId: string): Promise<boolean>;
  processNotificationOutbox(now: Date): Promise<OutboxProcessSummary>;
};

export function createScraperCompleteHandler(dependencies: ScraperCompleteDependencies) {
  return (request: Request): Promise<Response> =>
    routeResponse(async () => {
      requireBearer(request, dependencies.secret);
      const body = await parseBody(request, BrowserCompleteRequestSchema, SMALL_BODY_LIMIT);
      const completed = await dependencies.completeScanRun({
        scanRunId: body.scanRunId,
        finishedAt: new Date(body.finishedAt),
      });
      if (completed.run.status === "running") throw new RequestConflictError();
      await dependencies.finalizeImmediateBatch(body.scanRunId);
      const notificationQueued = await dependencies.hasImmediateNotification(body.scanRunId);
      await dependencies.processNotificationOutbox(dependencies.now());
      return jsonResponse(
        BrowserCompleteResponseSchema.parse({ finalized: true, notificationQueued }),
      );
    });
}

type StaleSummary = { finalizedRunIds: string[]; queuedOutboxIds: string[] };

export type LightweightCronDependencies = {
  secret: string;
  now(): Date;
  finalizeStaleRuns(input: { now: Date }): Promise<StaleSummary>;
  runLightweightScan(input: {
    trigger: "schedule";
    slot: "morning-scan" | "evening-scan";
    now: Date;
  }): Promise<ScanSummary>;
  finalizeImmediateBatch(scanRunId: string): Promise<void>;
  processNotificationOutbox(now: Date): Promise<OutboxProcessSummary>;
};

export function createLightweightCronHandler(dependencies: LightweightCronDependencies) {
  return (request: Request): Promise<Response> =>
    routeResponse(async () => {
      requireBearer(request, dependencies.secret);
      const now = dependencies.now();
      const slot = activeScanSlot(now);
      if (slot === null) {
        return jsonResponse({ skipped: true, reason: "outside_local_slot" });
      }
      await dependencies.finalizeStaleRuns({ now });
      const summary = await dependencies.runLightweightScan({ trigger: "schedule", slot, now });
      if (!summary.skipped) await dependencies.finalizeImmediateBatch(summary.scanRunId);
      const notifications = await dependencies.processNotificationOutbox(now);
      return jsonResponse({ ...summary, notifications });
    });
}

export type DigestCronDependencies = {
  secret: string;
  now(): Date;
  finalizeStaleRuns(input: { now: Date }): Promise<StaleSummary>;
  buildAndQueueDigest(input: { now: Date }): Promise<{ outboxId: string }>;
  processNotificationOutbox(now: Date): Promise<OutboxProcessSummary>;
};

export function createDigestCronHandler(dependencies: DigestCronDependencies) {
  return (request: Request): Promise<Response> =>
    routeResponse(async () => {
      requireBearer(request, dependencies.secret);
      const now = dependencies.now();
      if (!isDenverSlot(now, 18)) {
        return jsonResponse({ skipped: true, reason: "outside_local_slot" });
      }
      await dependencies.finalizeStaleRuns({ now });
      const digest = await dependencies.buildAndQueueDigest({ now });
      const notifications = await dependencies.processNotificationOutbox(now);
      return jsonResponse({ skipped: false, ...digest, notifications });
    });
}
