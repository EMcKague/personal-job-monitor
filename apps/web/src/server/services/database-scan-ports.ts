import { randomUUID } from "node:crypto";
import {
  completeScanRun,
  createScanRun,
  finalizeStaleBrowserRun as finalizeStaleBrowserRunInDatabase,
  ingestScrapeResultWithSourceScan,
  leaseSources,
  listStaleBrowserRunIds,
  recordSourceScan,
  releaseSourceLease,
  updateSource,
  type Database,
  type SourceWithCompany,
} from "@job-monitor/db";
import type { AdapterRegistry } from "../adapter-registry";
import type { StaleRunPorts } from "./finalize-stale-runs";
import type { LeasedScanSource, ScanPorts } from "./run-lightweight-scan";

type RuntimeDependencies = {
  adapters: AdapterRegistry;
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
    async markSourceAttempted({ sourceId, attemptedAt }) {
      await updateSource(db, sourceId, { lastAttemptedAt: attemptedAt });
    },
    async ingestResult(input) {
      const source = leasedRows.get(sourceKey(input.scanRunId, input.source.id));
      if (!source) throw new Error(`leased source context not found: ${input.source.id}`);
      const { summary } = await ingestScrapeResultWithSourceScan(db, {
        scanRunId: input.scanRunId,
        source,
        result: input.result,
        observedAt: input.observedAt,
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
      return summary;
    },
    async recordSourceScan(input) {
      await recordSourceScan(db, input);
    },
    async updateSourceHealth(input) {
      await updateSource(db, input.sourceId, {
        status: input.health.status,
        consecutiveFailures: input.health.consecutiveFailures,
        consecutiveBudgetFailures: input.health.consecutiveBudgetFailures,
        ...(input.lastSucceededAt ? { lastSucceededAt: input.lastSucceededAt } : {}),
        ...(input.lastJobCount !== undefined ? { lastJobCount: input.lastJobCount } : {}),
      });
    },
    async releaseSourceLease(input) {
      try {
        await releaseSourceLease(db, input.sourceId, input.scanRunId);
      } finally {
        leasedRows.delete(sourceKey(input.scanRunId, input.sourceId));
      }
    },
    async completeRun(input) {
      await completeScanRun(db, {
        id: input.scanRunId,
        status: input.status,
        finishedAt: input.finishedAt,
        expectedSources: input.expectedSources,
        completedSources: input.completedSources,
        summary: input.summary,
      });
    },
  };
}

export function createDatabaseStaleRunPorts(db: Database): StaleRunPorts {
  return {
    listCandidateRunIds: ({ now }) => listStaleBrowserRunIds(db, now),
    async finalizeStaleBrowserRun(input) {
      const { finalized, outboxId } = await finalizeStaleBrowserRunInDatabase(db, input);
      return { finalized, outboxId };
    },
  };
}
