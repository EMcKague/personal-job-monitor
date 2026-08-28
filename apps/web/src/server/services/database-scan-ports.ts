import { randomUUID } from "node:crypto";
import {
  createScanRun,
  finalizeLightweightScanRun,
  finalizeStaleScanRun as finalizeStaleRunInDatabase,
  ingestLightweightScrapeResultWithSourceScanAndHealth,
  leaseSources,
  listStaleScanRunIds,
  markLightweightSourceAttempted,
  recordLightweightSourceScan,
  releaseSourceLease,
  updateLightweightSourceHealth,
  type Database,
  type SourceWithCompany,
} from "@job-monitor/db";
import type { AdapterRegistry } from "../adapter-registry";
import type { StaleRunPorts } from "./finalize-stale-runs";
import type { LeasedScanSource, ScanPorts } from "./run-lightweight-scan";

type RuntimeDependencies = {
  adapters: AdapterRegistry;
  lifecycleSignal?: AbortSignal;
  now?: () => Date;
  random?: () => number;
  randomId?: () => string;
  sleep?: (ms: number) => Promise<void>;
};

function leasedSource(row: SourceWithCompany): LeasedScanSource {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    adapterType: row.adapterType,
    adapterConfig: row.adapterConfig,
    status: row.status,
    consecutiveFailures: row.consecutiveFailures,
    consecutiveBudgetFailures: row.consecutiveBudgetFailures,
  };
}

function sourceKey(scanRunId: string, sourceId: string): string {
  return `${scanRunId}:${sourceId}`;
}

export function createDatabaseScanPorts(
  db: Database,
  dependencies: RuntimeDependencies,
): ScanPorts {
  const terminateDatabase = (): void => {
    void db.$client.end({ timeout: 0 }).catch(() => undefined);
  };
  if (dependencies.lifecycleSignal?.aborted) terminateDatabase();
  else dependencies.lifecycleSignal?.addEventListener("abort", terminateDatabase, { once: true });
  const leasedRows = new Map<string, SourceWithCompany>();
  const now = dependencies.now ?? (() => new Date());

  return {
    adapters: dependencies.adapters,
    now,
    random: dependencies.random ?? Math.random,
    randomId: dependencies.randomId ?? randomUUID,
    sleep:
      dependencies.sleep ??
      ((ms) => new Promise<void>((resolve) => globalThis.setTimeout(resolve, ms))),
    async createRun(input) {
      const { created, run } = await createScanRun(db, { ...input, expectedSources: 0 });
      return {
        created,
        scanRunId: run.id,
        status: run.status,
        startedAt: run.startedAt,
      };
    },
    async leaseSources(input) {
      const rows = await leaseSources(db, input);
      for (const row of rows) leasedRows.set(sourceKey(input.scanRunId, row.id), row);
      return rows.map(leasedSource);
    },
    async markSourceAttempted(input) {
      await markLightweightSourceAttempted(db, input);
    },
    async ingestResult(input) {
      const source = leasedRows.get(sourceKey(input.fence.scanRunId, input.source.id));
      if (!source) throw new Error(`leased source context not found: ${input.source.id}`);
      const { summary } = await ingestLightweightScrapeResultWithSourceScanAndHealth(db, {
        fence: input.fence,
        source,
        result: input.result,
        observedAt: input.observedAt,
        health: input.health,
        ...(input.lastSucceededAt === undefined ? {} : { lastSucceededAt: input.lastSucceededAt }),
        ...(input.lastJobCount === undefined ? {} : { lastJobCount: input.lastJobCount }),
        sourceScan: {
          adapterType: input.sourceScan.adapterType,
          startedAt: input.sourceScan.startedAt,
          finishedAt: input.sourceScan.finishedAt,
          durationMs: input.sourceScan.durationMs,
          observedCount: input.sourceScan.observedCount,
          complete: input.sourceScan.complete,
          status: input.sourceScan.status,
          diagnostics: input.sourceScan.diagnostics,
        },
      });
      return { summary, sourceHealthPersisted: true };
    },
    async recordSourceScan(input) {
      await recordLightweightSourceScan(db, {
        fence: input.fence,
        sourceScan: {
          adapterType: input.sourceScan.adapterType,
          startedAt: input.sourceScan.startedAt,
          finishedAt: input.sourceScan.finishedAt,
          durationMs: input.sourceScan.durationMs,
          observedCount: input.sourceScan.observedCount,
          complete: input.sourceScan.complete,
          status: input.sourceScan.status,
          diagnostics: input.sourceScan.diagnostics,
        },
      });
    },
    async updateSourceHealth(input) {
      await updateLightweightSourceHealth(db, input);
    },
    async releaseSourceLease(input) {
      try {
        await releaseSourceLease(db, input.sourceId, input.scanRunId);
      } finally {
        leasedRows.delete(sourceKey(input.scanRunId, input.sourceId));
      }
    },
    async completeRun(input) {
      const { summary } = await finalizeLightweightScanRun(db, {
        scanRunId: input.scanRunId,
        finishedAt: input.finishedAt,
      });
      return summary;
    },
  };
}

export function createDatabaseStaleRunPorts(db: Database): StaleRunPorts {
  return {
    listCandidateRunIds: ({ now }) => listStaleScanRunIds(db, now),
    async finalizeStaleRun(input) {
      const { finalized, outboxId } = await finalizeStaleRunInDatabase(db, input);
      return { finalized, outboxId };
    },
  };
}
