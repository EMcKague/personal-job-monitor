import {
  BrowserAssignmentsSchema,
  BrowserCompleteRequestSchema,
  BrowserCompleteResponseSchema,
  BrowserIngestRequestSchema,
  BrowserIngestResponseSchema,
  BrowserSourcesRequestSchema,
  BROWSER_ASSIGNMENT_LEASE_MS,
  BROWSER_SOURCE_BUDGET_MS,
  LIGHTWEIGHT_SCAN_BUDGET_MS,
  isDenverSlot,
  scheduleKey,
  type IngestSummary,
  type SourceAssignment,
} from "@job-monitor/core";
import {
  BrowserIngestionConflictError,
  type CreateScanRunInput,
  type ScanRun,
  type SourceWithCompany,
} from "@job-monitor/db";
import type { BrowserIngestionInput } from "../services/browser-ingestion";
import type { OutboxProcessSummary } from "../services/notifications";
import type { ScanSummary } from "../services/run-lightweight-scan";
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

type SafeSchema<T> = {
  safeParse(input: unknown): { success: true; data: T } | { success: false };
};

async function cancelBody(body: ReadableStream<Uint8Array> | null): Promise<void> {
  if (!body) return;
  try {
    await body.cancel();
  } catch {
    // Rejection does not change the safe invalid-request result.
  }
}

async function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try {
    await reader.cancel();
  } catch {
    // Rejection does not change the safe invalid-request result.
  }
}

async function readBoundedBody(request: Request, limit: number): Promise<Uint8Array> {
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null) {
    if (!/^\d+$/.test(declaredLength)) {
      await cancelBody(request.body);
      throw new InvalidRequestError();
    }
    const length = Number(declaredLength);
    if (!Number.isSafeInteger(length) || length < 0 || length > limit) {
      await cancelBody(request.body);
      throw new InvalidRequestError();
    }
  }

  if (!request.body) throw new InvalidRequestError();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total > limit - value.byteLength) {
        await cancelReader(reader);
        throw new InvalidRequestError();
      }
      total += value.byteLength;
      chunks.push(value);
    }
  } catch {
    await cancelReader(reader);
    throw new InvalidRequestError();
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function parseBody<T>(request: Request, schema: SafeSchema<T>, limit: number): Promise<T> {
  const bytes = await readBoundedBody(request, limit);

  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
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

type ReplaySources = (input: {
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
  replaySources: ReplaySources;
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
    budgetMs: BROWSER_SOURCE_BUDGET_MS,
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
      const sourceRequest = {
        scanRunId: created.run.id,
        ...(body.requestedSourceId === undefined
          ? {}
          : { requestedSourceId: body.requestedSourceId }),
        limit: SOURCE_LIMIT,
        now,
        leaseMs: BROWSER_ASSIGNMENT_LEASE_MS,
      };
      const leased = created.created
        ? await dependencies.leaseSources({ runtime: "github_actions", ...sourceRequest })
        : await dependencies.replaySources(sourceRequest);
      const response = BrowserAssignmentsSchema.parse({
        scanRunId: created.run.id,
        sources: leased
          .filter(({ leaseOwner }) => leaseOwner === created.run.id)
          .map((row) => assignment(row, created.run.id)),
      });
      return jsonResponse(response);
    });
}

export type ScraperIngestDependencies = {
  secret: string;
  now(): Date;
  processBrowserResult(input: BrowserIngestionInput): Promise<IngestSummary>;
};

export function createScraperIngestHandler(dependencies: ScraperIngestDependencies) {
  return (request: Request): Promise<Response> =>
    routeResponse(async () => {
      requireBearer(request, dependencies.secret);
      const body = await parseBody(request, BrowserIngestRequestSchema, INGEST_BODY_LIMIT);
      if (body.result.sourceId !== body.sourceId) throw new InvalidRequestError();
      const summary = await dependencies.processBrowserResult({
        scanRunId: body.scanRunId,
        sourceId: body.sourceId,
        result: body.result,
        observedAt: dependencies.now(),
      });

      return jsonResponse(BrowserIngestResponseSchema.parse({ accepted: true, summary }));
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
    signal: AbortSignal;
    lifecycleSignal: AbortSignal;
  }): Promise<ScanSummary>;
  isScanRunTerminal(scanRunId: string): Promise<boolean>;
  finalizeImmediateBatch(scanRunId: string): Promise<void>;
  processNotificationOutbox(
    now: Date,
    options?: { signal?: AbortSignal },
  ): Promise<OutboxProcessSummary>;
};

class LightweightLifecycleDeadlineError extends Error {
  constructor() {
    super("Lightweight lifecycle deadline reached");
    this.name = "LightweightLifecycleDeadlineError";
  }
}

async function runWithinLifecycle<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  if (signal.aborted) throw new LightweightLifecycleDeadlineError();
  let rejectAbort: ((error: LightweightLifecycleDeadlineError) => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const abort = () => rejectAbort?.(new LightweightLifecycleDeadlineError());
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([Promise.resolve().then(operation), aborted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export function createLightweightCronHandler(dependencies: LightweightCronDependencies) {
  return (request: Request): Promise<Response> =>
    routeResponse(async () => {
      requireBearer(request, dependencies.secret);
      const now = dependencies.now();
      const slot = activeScanSlot(now);
      if (slot === null) {
        return jsonResponse({ skipped: true, reason: "outside_local_slot" });
      }
      const lifecycleController = new AbortController();
      const lifecycleTimer = setTimeout(
        () => lifecycleController.abort(new LightweightLifecycleDeadlineError()),
        LIGHTWEIGHT_SCAN_BUDGET_MS,
      );
      try {
        await runWithinLifecycle(lifecycleController.signal, () =>
          dependencies.finalizeStaleRuns({ now }),
        );
        const summary = await runWithinLifecycle(lifecycleController.signal, () =>
          dependencies.runLightweightScan({
            trigger: "schedule",
            slot,
            now,
            signal: request.signal,
            lifecycleSignal: lifecycleController.signal,
          }),
        );
        const terminal =
          !summary.skipped ||
          (await runWithinLifecycle(lifecycleController.signal, () =>
            dependencies.isScanRunTerminal(summary.scanRunId),
          ));
        if (terminal) {
          await runWithinLifecycle(lifecycleController.signal, () =>
            dependencies.finalizeImmediateBatch(summary.scanRunId),
          );
        }
        const notifications = await runWithinLifecycle(lifecycleController.signal, () =>
          dependencies.processNotificationOutbox(dependencies.now(), {
            signal: lifecycleController.signal,
          }),
        );
        return jsonResponse({ ...summary, notifications });
      } finally {
        clearTimeout(lifecycleTimer);
      }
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
