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
import { createResendSender } from "@job-monitor/email";
import { revalidatePath } from "next/cache";
import { createAdapterRegistry } from "./adapter-registry";
import { createE2eServerRuntime, type E2eServerRuntime } from "./e2e-runtime";
import { resolveHost } from "./resolve-host";
import type { SourceActionRuntime } from "./source-actions";
import { createDatabaseScanPorts } from "./services/database-scan-ports";
import { runManualScanLifecycle } from "./services/manual-scan-notifications";
import { finalizeImmediateBatch, processNotificationOutbox } from "./services/notifications";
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
    // This client exists only for this action. A forced close cancels any operation that lost a
    // lifecycle race instead of turning the action's hard deadline into an unbounded drain wait.
    await db.$client.end({ timeout: 0 });
  }
}

function detectionDependencies(
  db: Database,
  e2eRuntime: E2eServerRuntime | null,
): SourceDetectionDependencies {
  const safeFetch = e2eRuntime?.fetch ?? createSafeFetch({ resolve: resolveHost });
  return {
    db,
    validateUrl: (url) =>
      e2eRuntime
        ? Promise.resolve(e2eRuntime.validateSourceUrl(url))
        : validatePublicHttpsUrl(url, resolveHost),
    detect: (url) => detectSource({ url, fetch: safeFetch }),
  };
}

export function composeProductionSourceActionRuntime(): SourceActionRuntime {
  const e2eRuntime = createE2eServerRuntime(process.env);
  const now = e2eRuntime?.now ?? (() => new Date());
  return {
    createSource(input) {
      return withDatabase(async (db) => {
        const dependencies = detectionDependencies(db, e2eRuntime);
        return createSourceFromUrlWithDependencies(input, dependencies);
      });
    },
    updateSource(input) {
      return withDatabase((db) =>
        updateSourceFromUrlWithDependencies(input, detectionDependencies(db, e2eRuntime)),
      );
    },
    applyOverride(input) {
      return withDatabase(async (db) => {
        await applySourceOverride(db, input);
      });
    },
    resetClassification(sourceId) {
      return withDatabase(async (db) => {
        await resetSourceClassificationWithDependencies(
          sourceId,
          detectionDependencies(db, e2eRuntime),
        );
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
        const safeFetch = e2eRuntime?.fetch ?? createSafeFetch({ resolve: resolveHost });
        const adapters = createAdapterRegistry([
          createGreenhouseAdapter(safeFetch),
          createLeverAdapter(safeFetch),
          createAshbyAdapter(safeFetch),
          createStaticHtmlAdapter(safeFetch),
        ]);
        const sender =
          e2eRuntime?.sender ??
          createResendSender(
            process.env.RESEND_API_KEY ??
              (() => {
                throw new Error("Dashboard email delivery is not configured");
              })(),
          );
        return runManualScanLifecycle({
          runScan: (signal) =>
            scanSourceNowWithDependencies(sourceId, {
              loadSource: (id) => findSourceWithCompanyById(db, id),
              now,
              runScan: async (input) => {
                return runLightweightScan({
                  ...input,
                  signal,
                  ports: createDatabaseScanPorts(db, {
                    adapters,
                    now,
                    lifecycleSignal: signal,
                  }),
                });
              },
            }),
          finalizeImmediateBatch: (scanRunId) => finalizeImmediateBatch(db, scanRunId),
          processNotificationOutbox: (finishedAt, options) =>
            processNotificationOutbox(db, sender, finishedAt, undefined, options.signal),
          now,
        });
      });
    },
    now,
    revalidatePath,
  };
}
