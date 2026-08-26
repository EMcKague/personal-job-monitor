import { and, eq } from "drizzle-orm";
import type { Database } from "./client";
import {
  scanRuns,
  sourceScans,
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
  completedSources: number;
  summary: Record<string, unknown>;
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

export async function completeScanRun(db: Database, input: CompleteScanRunInput): Promise<ScanRun> {
  const [completed] = await db
    .update(scanRuns)
    .set({
      status: input.status,
      finishedAt: input.finishedAt,
      completedSources: input.completedSources,
      summary: input.summary,
    })
    .where(eq(scanRuns.id, input.id))
    .returning();
  if (!completed) throw new Error(`scan run not found: ${input.id}`);
  return completed;
}
