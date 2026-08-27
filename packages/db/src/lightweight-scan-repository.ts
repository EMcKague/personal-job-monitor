import type { IngestSummary } from "@job-monitor/core";
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { Database } from "./client";
import {
  ingestScrapeResultWithSourceScanInTransaction,
  type IngestScrapeResultWithSourceScanInput,
} from "./ingest-result";
import type { JobTransaction } from "./job-repository";
import type { RecordSourceScanInput } from "./scan-repository";
import { scanRuns, sourceScans, sources, type SourceScan, type SourceStatus } from "./schema";

export type LightweightScanFence = {
  scanRunId: string;
  sourceId: string;
};

export type LightweightScanConflictCode =
  "scan_not_found" | "scan_not_lightweight" | "scan_already_finalized" | "source_lease_inactive";

export class LightweightScanConflictError extends Error {
  constructor(readonly code: LightweightScanConflictCode) {
    super(`lightweight scan conflict: ${code}`);
    this.name = "LightweightScanConflictError";
  }
}

export type LightweightIngestInput = Omit<IngestScrapeResultWithSourceScanInput, "scanRunId"> & {
  fence: LightweightScanFence;
};

export type LightweightSourceHealthInput = {
  fence: LightweightScanFence;
  health: {
    status: SourceStatus;
    consecutiveFailures: number;
    consecutiveBudgetFailures: number;
  };
  lastSucceededAt?: Date;
  lastJobCount?: number;
};

async function requireLightweightFence(
  tx: JobTransaction,
  fence: LightweightScanFence,
): Promise<void> {
  const [run] = await tx
    .select({ runtime: scanRuns.runtime, status: scanRuns.status })
    .from(scanRuns)
    .where(eq(scanRuns.id, fence.scanRunId))
    .limit(1)
    .for("update");
  if (!run) throw new LightweightScanConflictError("scan_not_found");
  if (run.runtime !== "vercel") {
    throw new LightweightScanConflictError("scan_not_lightweight");
  }
  if (run.status !== "running") {
    throw new LightweightScanConflictError("scan_already_finalized");
  }

  const [source] = await tx
    .select({ id: sources.id })
    .from(sources)
    .where(
      and(
        eq(sources.id, fence.sourceId),
        eq(sources.runtime, "vercel"),
        eq(sources.active, true),
        isNull(sources.archivedAt),
        inArray(sources.status, ["healthy", "warning", "failing"]),
        eq(sources.leaseOwner, fence.scanRunId),
        gt(sources.leaseExpiresAt, sql`clock_timestamp()`),
      ),
    )
    .limit(1)
    .for("update");
  if (!source) throw new LightweightScanConflictError("source_lease_inactive");
}

export async function markLightweightSourceAttemptedInTransaction(
  tx: JobTransaction,
  input: { fence: LightweightScanFence; attemptedAt: Date },
): Promise<void> {
  await requireLightweightFence(tx, input.fence);
  await tx
    .update(sources)
    .set({ lastAttemptedAt: input.attemptedAt, updatedAt: input.attemptedAt })
    .where(eq(sources.id, input.fence.sourceId));
}

export async function markLightweightSourceAttempted(
  db: Database,
  input: { fence: LightweightScanFence; attemptedAt: Date },
): Promise<void> {
  await db.transaction((tx) => markLightweightSourceAttemptedInTransaction(tx, input));
}

export async function ingestLightweightScrapeResultWithSourceScanInTransaction(
  tx: JobTransaction,
  input: LightweightIngestInput,
): Promise<{ sourceScan: SourceScan; summary: IngestSummary }> {
  if (input.source.id !== input.fence.sourceId) {
    throw new Error(`lightweight source mismatch: ${input.source.id}`);
  }
  await requireLightweightFence(tx, input.fence);
  return ingestScrapeResultWithSourceScanInTransaction(tx, {
    scanRunId: input.fence.scanRunId,
    source: input.source,
    result: input.result,
    observedAt: input.observedAt,
    sourceScan: input.sourceScan,
  });
}

export async function ingestLightweightScrapeResultWithSourceScan(
  db: Database,
  input: LightweightIngestInput,
): Promise<{ sourceScan: SourceScan; summary: IngestSummary }> {
  return db.transaction((tx) =>
    ingestLightweightScrapeResultWithSourceScanInTransaction(tx, input),
  );
}

export async function recordLightweightSourceScanInTransaction(
  tx: JobTransaction,
  input: {
    fence: LightweightScanFence;
    sourceScan: Omit<RecordSourceScanInput, "scanRunId" | "sourceId">;
  },
): Promise<SourceScan> {
  await requireLightweightFence(tx, input.fence);
  const values: RecordSourceScanInput = {
    ...input.sourceScan,
    scanRunId: input.fence.scanRunId,
    sourceId: input.fence.sourceId,
  };
  const [created] = await tx
    .insert(sourceScans)
    .values(values)
    .onConflictDoNothing({ target: [sourceScans.scanRunId, sourceScans.sourceId] })
    .returning();
  if (created) return created;

  const [existing] = await tx
    .select()
    .from(sourceScans)
    .where(
      and(
        eq(sourceScans.scanRunId, input.fence.scanRunId),
        eq(sourceScans.sourceId, input.fence.sourceId),
      ),
    )
    .limit(1);
  if (!existing) {
    throw new Error(
      `source scan conflict could not be reloaded: ${input.fence.scanRunId}/${input.fence.sourceId}`,
    );
  }
  return existing;
}

export async function recordLightweightSourceScan(
  db: Database,
  input: {
    fence: LightweightScanFence;
    sourceScan: Omit<RecordSourceScanInput, "scanRunId" | "sourceId">;
  },
): Promise<SourceScan> {
  return db.transaction((tx) => recordLightweightSourceScanInTransaction(tx, input));
}

export async function updateLightweightSourceHealthInTransaction(
  tx: JobTransaction,
  input: LightweightSourceHealthInput,
): Promise<void> {
  await requireLightweightFence(tx, input.fence);
  await tx
    .update(sources)
    .set({
      status: input.health.status,
      consecutiveFailures: input.health.consecutiveFailures,
      consecutiveBudgetFailures: input.health.consecutiveBudgetFailures,
      ...(input.lastSucceededAt === undefined ? {} : { lastSucceededAt: input.lastSucceededAt }),
      ...(input.lastJobCount === undefined ? {} : { lastJobCount: input.lastJobCount }),
      updatedAt: new Date(),
    })
    .where(eq(sources.id, input.fence.sourceId));
}

export async function updateLightweightSourceHealth(
  db: Database,
  input: LightweightSourceHealthInput,
): Promise<void> {
  await db.transaction((tx) => updateLightweightSourceHealthInTransaction(tx, input));
}
