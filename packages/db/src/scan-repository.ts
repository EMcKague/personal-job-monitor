import { and, eq, gt, lte, or, sql } from "drizzle-orm";
import { BROWSER_RUN_BUDGET_MS, LIGHTWEIGHT_SCAN_BUDGET_MS } from "@job-monitor/core";
import type { Database } from "./client";
import { BrowserIngestionConflictError } from "./ingest-result";
import type { JobTransaction } from "./job-repository";
import { immediateOutboxDetails } from "./notification-repository";
import {
  scanRuns,
  jobEvents,
  notificationOutbox,
  sourceScans,
  sources,
  type ScanRun,
  type ScanStatus,
  type ScanTrigger,
  type SourceRuntime,
  type SourceScan,
  type SourceStatus,
} from "./schema";

export type CreateScanRunInput = {
  idempotencyKey: string;
  runtime: SourceRuntime;
  trigger: ScanTrigger;
  slot?: string | null;
  localDate?: string | null;
  startedAt: Date;
  expectedSources: number;
};

export type RecordSourceScanInput = {
  scanRunId: string;
  sourceId: string;
  adapterType: string;
  startedAt: Date;
  finishedAt: Date;
  durationMs: number;
  observedCount: number;
  complete: boolean;
  status: SourceStatus;
  diagnostics: unknown[];
};

export type CompleteScanRunInput = {
  id: string;
  status: Exclude<ScanStatus, "running">;
  finishedAt: Date;
  summary: Record<string, unknown>;
};

export type LightweightScanRunSummary = {
  sourcesSucceeded: number;
  sourcesFailed: number;
  newApplyNowJobIds: string[];
  newGoalJobIds: string[];
};

export type FinalizeLightweightScanRunResult = {
  finalized: boolean;
  run: ScanRun;
  summary: LightweightScanRunSummary;
};

export async function createScanRun(
  db: Database,
  input: CreateScanRunInput,
): Promise<{ created: boolean; run: ScanRun }> {
  const [created] = await db
    .insert(scanRuns)
    .values({
      idempotencyKey: input.idempotencyKey,
      runtime: input.runtime,
      trigger: input.trigger,
      slot: input.slot ?? null,
      localDate: input.localDate ?? null,
      startedAt: input.startedAt,
      expectedSources: input.expectedSources,
    })
    .onConflictDoNothing({ target: scanRuns.idempotencyKey })
    .returning();
  if (created) return { created: true, run: created };

  const [existing] = await db
    .select()
    .from(scanRuns)
    .where(eq(scanRuns.idempotencyKey, input.idempotencyKey))
    .limit(1);
  if (!existing)
    throw new Error(`scan run conflict could not be reloaded: ${input.idempotencyKey}`);
  return { created: false, run: existing };
}

export async function recordSourceScan(
  db: Database,
  input: RecordSourceScanInput,
): Promise<SourceScan> {
  const [created] = await db
    .insert(sourceScans)
    .values(input)
    .onConflictDoNothing({ target: [sourceScans.scanRunId, sourceScans.sourceId] })
    .returning();
  if (created) return created;

  const [existing] = await db
    .select()
    .from(sourceScans)
    .where(
      and(eq(sourceScans.scanRunId, input.scanRunId), eq(sourceScans.sourceId, input.sourceId)),
    )
    .limit(1);
  if (!existing) {
    throw new Error(
      `source scan conflict could not be reloaded: ${input.scanRunId}/${input.sourceId}`,
    );
  }
  return existing;
}

export async function completeScanRun(
  db: Database,
  input: CompleteScanRunInput,
): Promise<{ finalized: boolean; run: ScanRun }> {
  return db.transaction((tx) => completeScanRunInTransaction(tx, input));
}

export async function completeBrowserScanRun(
  db: Database,
  input: { id: string; finishedAt: Date },
): Promise<{ finalized: boolean; run: ScanRun }> {
  return db.transaction(async (tx) => {
    const [run] = await tx
      .select()
      .from(scanRuns)
      .where(eq(scanRuns.id, input.id))
      .limit(1)
      .for("update");
    if (!run) throw new BrowserIngestionConflictError("scan_not_found");
    if (run.runtime !== "github_actions") {
      throw new BrowserIngestionConflictError("scan_not_browser");
    }
    if (run.status !== "running") {
      await releaseRunLeases(tx, run.id, input.finishedAt);
      return { finalized: false, run };
    }

    const outcomes = await tx
      .select({ complete: sourceScans.complete })
      .from(sourceScans)
      .where(eq(sourceScans.scanRunId, run.id));
    const sourcesSucceeded = Math.min(
      outcomes.filter(({ complete }) => complete).length,
      run.expectedSources,
    );
    const sourcesFailed = Math.max(0, run.expectedSources - sourcesSucceeded);
    const status: Exclude<ScanStatus, "running"> =
      run.expectedSources === 0 || sourcesSucceeded === run.expectedSources
        ? "complete"
        : sourcesSucceeded === 0
          ? "failed"
          : "partial";
    const completed = await completeScanRunInTransaction(tx, {
      id: run.id,
      status,
      finishedAt: input.finishedAt,
      summary: { sourcesSucceeded, sourcesFailed },
    });
    await releaseRunLeases(tx, run.id, input.finishedAt);
    return completed;
  });
}

async function releaseRunLeases(
  tx: JobTransaction,
  scanRunId: string,
  releasedAt: Date,
): Promise<void> {
  await tx
    .update(sources)
    .set({ leaseOwner: null, leaseExpiresAt: null, updatedAt: releasedAt })
    .where(eq(sources.leaseOwner, scanRunId));
}

async function stageImmediateOutboxInTransaction(
  tx: JobTransaction,
  scanRunId: string,
  jobIds: readonly string[],
  queuedAt: Date,
): Promise<string | null> {
  const details = immediateOutboxDetails(scanRunId, jobIds);
  if (!details) return null;
  const [outbox] = await tx
    .insert(notificationOutbox)
    .values({
      type: "immediate",
      idempotencyKey: details.idempotencyKey,
      payload: details.payload,
      nextAttemptAt: queuedAt,
      createdAt: queuedAt,
      updatedAt: queuedAt,
    })
    .onConflictDoNothing({ target: notificationOutbox.idempotencyKey })
    .returning({ id: notificationOutbox.id });
  if (outbox) return outbox.id;

  const [existing] = await tx
    .select({ id: notificationOutbox.id })
    .from(notificationOutbox)
    .where(eq(notificationOutbox.idempotencyKey, details.idempotencyKey))
    .limit(1);
  if (!existing) throw new Error(`immediate outbox could not be reloaded: ${scanRunId}`);
  return existing.id;
}

export async function finalizeLightweightScanRun(
  db: Database,
  input: { scanRunId: string; finishedAt: Date },
): Promise<FinalizeLightweightScanRunResult> {
  return db.transaction((tx) => finalizeLightweightScanRunInTransaction(tx, input));
}

export async function finalizeLightweightScanRunInTransaction(
  tx: JobTransaction,
  input: { scanRunId: string; finishedAt: Date },
): Promise<FinalizeLightweightScanRunResult> {
  const [run] = await tx
    .select()
    .from(scanRuns)
    .where(eq(scanRuns.id, input.scanRunId))
    .limit(1)
    .for("update");
  if (!run) throw new Error(`scan run not found: ${input.scanRunId}`);
  if (run.runtime !== "vercel") {
    throw new Error(`scan run is not lightweight: ${input.scanRunId}`);
  }

  const outcomes = await countDurableSourceOutcomes(tx, run.id, run.expectedSources);
  const events = await tx
    .select({ jobId: jobEvents.jobId, matchCategory: jobEvents.matchCategory })
    .from(jobEvents)
    .where(and(eq(jobEvents.scanRunId, run.id), eq(jobEvents.eventType, "discovered")))
    .orderBy(jobEvents.matchCategory, jobEvents.jobId);
  const newApplyNowJobIds = [
    ...new Set(
      events.filter(({ matchCategory }) => matchCategory === "apply_now").map(({ jobId }) => jobId),
    ),
  ].sort();
  const newGoalJobIds = [
    ...new Set(
      events.filter(({ matchCategory }) => matchCategory === "goal").map(({ jobId }) => jobId),
    ),
  ].sort();
  const summary: LightweightScanRunSummary = {
    sourcesSucceeded: outcomes.succeeded,
    sourcesFailed: Math.max(0, run.expectedSources - outcomes.succeeded),
    newApplyNowJobIds,
    newGoalJobIds,
  };
  if (run.status !== "running") {
    const queuedAt = run.finishedAt ?? input.finishedAt;
    await releaseRunLeases(tx, run.id, queuedAt);
    await stageImmediateOutboxInTransaction(tx, run.id, newApplyNowJobIds, queuedAt);
    return { finalized: false, run, summary };
  }

  const status: Exclude<ScanStatus, "running"> =
    run.expectedSources === 0 || outcomes.succeeded === run.expectedSources
      ? "complete"
      : outcomes.succeeded === 0
        ? "failed"
        : "partial";
  const [completed] = await tx
    .update(scanRuns)
    .set({
      status,
      finishedAt: input.finishedAt,
      completedSources: outcomes.completed,
      summary,
    })
    .where(and(eq(scanRuns.id, run.id), eq(scanRuns.status, "running")))
    .returning();
  if (completed) {
    await releaseRunLeases(tx, run.id, input.finishedAt);
    await stageImmediateOutboxInTransaction(tx, run.id, newApplyNowJobIds, input.finishedAt);
    return { finalized: true, run: completed, summary };
  }

  const [existing] = await tx.select().from(scanRuns).where(eq(scanRuns.id, run.id)).limit(1);
  if (!existing) throw new Error(`scan run not found after finalization: ${run.id}`);
  const queuedAt = existing.finishedAt ?? input.finishedAt;
  await releaseRunLeases(tx, run.id, queuedAt);
  await stageImmediateOutboxInTransaction(tx, run.id, newApplyNowJobIds, queuedAt);
  return { finalized: false, run: existing, summary };
}

export async function completeScanRunInTransaction(
  tx: JobTransaction,
  input: CompleteScanRunInput,
): Promise<{ finalized: boolean; run: ScanRun }> {
  const [run] = await tx
    .select()
    .from(scanRuns)
    .where(eq(scanRuns.id, input.id))
    .limit(1)
    .for("update");
  if (!run) throw new Error(`scan run not found: ${input.id}`);
  if (run.status !== "running") return { finalized: false, run };

  const completedSources = await countDurableCompletedSources(tx, run.id, run.expectedSources);
  const [completed] = await tx
    .update(scanRuns)
    .set({
      status: input.status,
      finishedAt: input.finishedAt,
      completedSources,
      summary: input.summary,
    })
    .where(and(eq(scanRuns.id, input.id), eq(scanRuns.status, "running")))
    .returning();
  if (completed) return { finalized: true, run: completed };

  const [existing] = await tx.select().from(scanRuns).where(eq(scanRuns.id, input.id)).limit(1);
  if (!existing) throw new Error(`scan run not found after completion: ${input.id}`);
  return { finalized: false, run: existing };
}

async function countDurableCompletedSources(
  tx: JobTransaction,
  scanRunId: string,
  expectedSources: number,
): Promise<number> {
  const [row] = await tx
    .select({ count: sql<number>`count(distinct ${sourceScans.sourceId})::int` })
    .from(sourceScans)
    .where(eq(sourceScans.scanRunId, scanRunId));
  return Math.min(row?.count ?? 0, expectedSources);
}

async function countDurableSourceOutcomes(
  tx: JobTransaction,
  scanRunId: string,
  expectedSources: number,
): Promise<{ completed: number; succeeded: number }> {
  const [row] = await tx
    .select({
      completed: sql<number>`count(distinct ${sourceScans.sourceId})::int`,
      succeeded: sql<number>`count(distinct ${sourceScans.sourceId}) filter (where ${sourceScans.complete})::int`,
    })
    .from(sourceScans)
    .where(eq(sourceScans.scanRunId, scanRunId));
  return {
    completed: Math.min(row?.completed ?? 0, expectedSources),
    succeeded: Math.min(row?.succeeded ?? 0, expectedSources),
  };
}

export async function listStaleScanRunIds(db: Database, now: Date): Promise<string[]> {
  const browserCutoff = new Date(now.getTime() - BROWSER_RUN_BUDGET_MS);
  const lightweightCutoff = new Date(now.getTime() - LIGHTWEIGHT_SCAN_BUDGET_MS);
  const rows = await db
    .select({ id: scanRuns.id })
    .from(scanRuns)
    .where(
      and(
        eq(scanRuns.status, "running"),
        or(
          and(eq(scanRuns.runtime, "github_actions"), lte(scanRuns.startedAt, browserCutoff)),
          and(eq(scanRuns.runtime, "vercel"), lte(scanRuns.startedAt, lightweightCutoff)),
        ),
      ),
    )
    .orderBy(scanRuns.startedAt, scanRuns.id);
  return rows.map(({ id }) => id);
}

/** @deprecated Use listStaleScanRunIds for cross-runtime recovery. */
export async function listStaleBrowserRunIds(db: Database, now: Date): Promise<string[]> {
  const cutoff = new Date(now.getTime() - BROWSER_RUN_BUDGET_MS);
  const rows = await db
    .select({ id: scanRuns.id })
    .from(scanRuns)
    .where(
      and(
        eq(scanRuns.runtime, "github_actions"),
        eq(scanRuns.status, "running"),
        lte(scanRuns.startedAt, cutoff),
      ),
    )
    .orderBy(scanRuns.startedAt, scanRuns.id);
  return rows.map(({ id }) => id);
}

function runBudgetMs(runtime: SourceRuntime): number {
  return runtime === "github_actions" ? BROWSER_RUN_BUDGET_MS : LIGHTWEIGHT_SCAN_BUDGET_MS;
}

export async function finalizeStaleScanRun(
  db: Database,
  input: { scanRunId: string; now: Date },
): Promise<{ finalized: boolean; outboxId: string | null; jobIds: string[] }> {
  return db.transaction((tx) => finalizeStaleScanRunInTransaction(tx, input));
}

export async function finalizeStaleBrowserRun(
  db: Database,
  input: { scanRunId: string; now: Date },
): Promise<{ finalized: boolean; outboxId: string | null; jobIds: string[] }> {
  return db.transaction((tx) =>
    finalizeStaleScanRunInTransactionForRuntime(tx, input, "github_actions"),
  );
}

export async function finalizeStaleScanRunInTransaction(
  tx: JobTransaction,
  input: { scanRunId: string; now: Date },
): Promise<{ finalized: boolean; outboxId: string | null; jobIds: string[] }> {
  return finalizeStaleScanRunInTransactionForRuntime(tx, input);
}

async function finalizeStaleScanRunInTransactionForRuntime(
  tx: JobTransaction,
  input: { scanRunId: string; now: Date },
  expectedRuntime?: SourceRuntime,
): Promise<{ finalized: boolean; outboxId: string | null; jobIds: string[] }> {
  const [run] = await tx
    .select()
    .from(scanRuns)
    .where(eq(scanRuns.id, input.scanRunId))
    .limit(1)
    .for("update");
  if (
    !run ||
    (expectedRuntime !== undefined && run.runtime !== expectedRuntime) ||
    run.status !== "running" ||
    run.startedAt.getTime() + runBudgetMs(run.runtime) > input.now.getTime()
  ) {
    return { finalized: false, outboxId: null, jobIds: [] };
  }

  const [liveLease] = await tx
    .select({ id: sources.id })
    .from(sources)
    .where(and(eq(sources.leaseOwner, run.id), gt(sources.leaseExpiresAt, input.now)))
    .limit(1);
  if (liveLease) return { finalized: false, outboxId: null, jobIds: [] };

  const discovered = await tx
    .select({ jobId: jobEvents.jobId, matchCategory: jobEvents.matchCategory })
    .from(jobEvents)
    .where(and(eq(jobEvents.scanRunId, run.id), eq(jobEvents.eventType, "discovered")))
    .orderBy(jobEvents.jobId);
  const jobIds = [
    ...new Set(
      discovered
        .filter(({ matchCategory }) => matchCategory === "apply_now")
        .map(({ jobId }) => jobId),
    ),
  ].sort();
  const goalJobIds = [
    ...new Set(
      discovered.filter(({ matchCategory }) => matchCategory === "goal").map(({ jobId }) => jobId),
    ),
  ].sort();
  const outcomes = await countDurableSourceOutcomes(tx, run.id, run.expectedSources);
  const sourcesFailed = Math.max(0, run.expectedSources - outcomes.succeeded);

  const [completed] = await tx
    .update(scanRuns)
    .set({
      status: "partial",
      finishedAt: input.now,
      completedSources: outcomes.completed,
      summary: {
        ...run.summary,
        sourcesSucceeded: outcomes.succeeded,
        sourcesFailed,
        newApplyNowJobIds: jobIds,
        ...(run.runtime === "vercel" ? { newGoalJobIds: goalJobIds } : {}),
        staleFinalized: true,
      },
    })
    .where(and(eq(scanRuns.id, run.id), eq(scanRuns.status, "running")))
    .returning({ id: scanRuns.id });
  if (!completed) return { finalized: false, outboxId: null, jobIds: [] };

  await releaseRunLeases(tx, run.id, input.now);

  const outboxId = await stageImmediateOutboxInTransaction(tx, run.id, jobIds, input.now);
  return { finalized: true, outboxId, jobIds };
}

export async function finalizeStaleBrowserRunInTransaction(
  tx: JobTransaction,
  input: { scanRunId: string; now: Date },
): Promise<{ finalized: boolean; outboxId: string | null; jobIds: string[] }> {
  return finalizeStaleScanRunInTransactionForRuntime(tx, input, "github_actions");
}
