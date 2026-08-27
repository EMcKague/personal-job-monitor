import {
  createAshbyAdapter,
  createGreenhouseAdapter,
  createLeverAdapter,
  createSafeFetch,
  createStaticHtmlAdapter,
  detectSource,
} from "@job-monitor/adapters";
import { validatePublicHttpsUrl } from "@job-monitor/core";
import {
  archiveSource,
  createDatabase,
  findSourceWithCompanyById,
  type Database,
} from "@job-monitor/db";
import { revalidatePath } from "next/cache";
import { createAdapterRegistry } from "./adapter-registry";
import { resolveHost } from "./resolve-host";
import type { SourceActionRuntime } from "./source-actions";
import { createDatabaseScanPorts } from "./services/database-scan-ports";
import {
  applySourceOverride,
  pauseSourceById,
  resetSourceClassificationWithDependencies,
  scanSourceNowWithDependencies,
  SourceManagementConflictError,
  updateSourceFromUrlWithDependencies,
  type SourceDetectionDependencies,
} from "./services/source-management";
import { createSourceFromUrlWithDependencies } from "./services/create-source";
import { runLightweightScan } from "./services/run-lightweight-scan";

function configuredDatabaseUrl(): string {
  const value = process.env.DATABASE_URL;
  if (!value) throw new Error("Dashboard database is not configured");
  return value;
}

async function withDatabase<T>(operation: (db: Database) => Promise<T>): Promise<T> {
  const db = createDatabase(configuredDatabaseUrl());
  try {
    return await operation(db);
  } finally {
    await db.close();
  }
}

function detectionDependencies(db: Database): SourceDetectionDependencies {
  const safeFetch = createSafeFetch({ resolve: resolveHost });
  return {
    db,
    validateUrl: (url) => validatePublicHttpsUrl(url, resolveHost),
    detect: (url) => detectSource({ url, fetch: safeFetch }),
  };
}

export function composeProductionSourceActionRuntime(): SourceActionRuntime {
  return {
    createSource(input) {
      return withDatabase(async (db) => {
        const dependencies = detectionDependencies(db);
        return createSourceFromUrlWithDependencies(input, dependencies);
      });
    },
    updateSource(input) {
      return withDatabase((db) =>
        updateSourceFromUrlWithDependencies(input, detectionDependencies(db)),
      );
    },
    applyOverride(input) {
      return withDatabase(async (db) => {
        await applySourceOverride(db, input);
      });
    },
    resetClassification(sourceId) {
      return withDatabase(async (db) => {
        await resetSourceClassificationWithDependencies(sourceId, detectionDependencies(db));
      });
    },
    pauseSource(sourceId) {
      return withDatabase(async (db) => {
        await pauseSourceById(db, sourceId);
      });
    },
    archiveSource(sourceId, archivedAt) {
      return withDatabase(async (db) => {
        const source = await findSourceWithCompanyById(db, sourceId);
        if (!source) throw new SourceManagementConflictError();
        await archiveSource(db, sourceId, archivedAt);
      });
    },
    scanSourceNow(sourceId) {
      return withDatabase(async (db) => {
        const safeFetch = createSafeFetch({ resolve: resolveHost });
        const adapters = createAdapterRegistry([
          createGreenhouseAdapter(safeFetch),
          createLeverAdapter(safeFetch),
          createAshbyAdapter(safeFetch),
          createStaticHtmlAdapter(safeFetch),
        ]);
        return scanSourceNowWithDependencies(sourceId, {
          loadSource: (id) => findSourceWithCompanyById(db, id),
          now: () => new Date(),
          runScan: async (input) => {
            return runLightweightScan({
              ...input,
              ports: createDatabaseScanPorts(db, { adapters }),
            });
          },
        });
      });
    },
    now: () => new Date(),
    revalidatePath,
  };
}
