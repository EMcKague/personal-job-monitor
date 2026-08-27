import { randomUUID } from "node:crypto";
import {
  createAshbyAdapter,
  createGreenhouseAdapter,
  createLeverAdapter,
  createSafeFetch,
  createStaticHtmlAdapter,
} from "@job-monitor/adapters";
import { parseWebEnv, type WebEnv } from "@job-monitor/config";
import {
  completeBrowserScanRun,
  createDatabase,
  createScanRun,
  findSourceWithCompanyById,
  ingestBrowserScrapeResultWithSourceScan,
  leaseSources,
  recordSourceScan,
  releaseSourceLease,
  updateSource,
  type Database,
} from "@job-monitor/db";
import { createResendSender, type EmailSender } from "@job-monitor/email";
import { createAdapterRegistry, type AdapterRegistry } from "../adapter-registry";
import { resolveHost } from "../resolve-host";
import {
  createDatabaseScanPorts,
  createDatabaseStaleRunPorts,
} from "../services/database-scan-ports";
import { buildAndQueueDigest } from "../services/digest";
import { finalizeStaleRuns } from "../services/finalize-stale-runs";
import { finalizeImmediateBatch, processNotificationOutbox } from "../services/notifications";
import { runLightweightScan } from "../services/run-lightweight-scan";
import {
  createDigestCronHandler,
  createLightweightCronHandler,
  createScraperCompleteHandler,
  createScraperIngestHandler,
  createScraperSourcesHandler,
} from "./routes";
import { safeErrorResponse } from "./responses";

type WebRuntime = {
  env: WebEnv;
  db: Database;
  sender: EmailSender;
  adapters: AdapterRegistry;
};

let cachedRuntime: WebRuntime | undefined;

function runtime(): WebRuntime {
  if (cachedRuntime) return cachedRuntime;
  const env = parseWebEnv(process.env);
  const db = createDatabase(env.DATABASE_URL);
  const safeFetch = createSafeFetch({ resolve: resolveHost });
  cachedRuntime = {
    env,
    db,
    sender: createResendSender(env.RESEND_API_KEY),
    adapters: createAdapterRegistry([
      createGreenhouseAdapter(safeFetch),
      createLeverAdapter(safeFetch),
      createAshbyAdapter(safeFetch),
      createStaticHtmlAdapter(safeFetch),
    ]),
  };
  return cachedRuntime;
}

async function hasImmediateNotification(db: Database, scanRunId: string): Promise<boolean> {
  const event = await db.query.jobEvents.findFirst({
    columns: { id: true },
    where: (table, { and, eq }) =>
      and(
        eq(table.scanRunId, scanRunId),
        eq(table.eventType, "discovered"),
        eq(table.matchCategory, "apply_now"),
      ),
  });
  return event !== undefined;
}

export async function handleScraperSources(request: Request): Promise<Response> {
  try {
    const { db, env } = runtime();
    return await createScraperSourcesHandler({
      secret: env.SCRAPER_INGEST_SECRET,
      now: () => new Date(),
      randomId: randomUUID,
      createScanRun: (input) => createScanRun(db, input),
      leaseSources: (input) => leaseSources(db, input),
    })(request);
  } catch (error) {
    return safeErrorResponse(error);
  }
}

export async function handleScraperIngest(request: Request): Promise<Response> {
  try {
    const { db, env } = runtime();
    return await createScraperIngestHandler({
      secret: env.SCRAPER_INGEST_SECRET,
      now: () => new Date(),
      findSource: (id) => findSourceWithCompanyById(db, id),
      ingestBrowserResult: (input) => ingestBrowserScrapeResultWithSourceScan(db, input),
      recordSourceScan: (input) => recordSourceScan(db, input),
      updateSource: (id, patch) => updateSource(db, id, patch),
      releaseSourceLease: (sourceId, owner) => releaseSourceLease(db, sourceId, owner),
    })(request);
  } catch (error) {
    return safeErrorResponse(error);
  }
}

export async function handleScraperComplete(request: Request): Promise<Response> {
  try {
    const { db, env, sender } = runtime();
    return await createScraperCompleteHandler({
      secret: env.SCRAPER_INGEST_SECRET,
      now: () => new Date(),
      completeScanRun: ({ scanRunId, finishedAt }) =>
        completeBrowserScanRun(db, { id: scanRunId, finishedAt }),
      finalizeImmediateBatch: (scanRunId) => finalizeImmediateBatch(db, scanRunId),
      hasImmediateNotification: (scanRunId) => hasImmediateNotification(db, scanRunId),
      processNotificationOutbox: (now) => processNotificationOutbox(db, sender, now),
    })(request);
  } catch (error) {
    return safeErrorResponse(error);
  }
}

export async function handleLightweightCron(request: Request): Promise<Response> {
  try {
    const { db, env, sender, adapters } = runtime();
    return await createLightweightCronHandler({
      secret: env.CRON_SECRET,
      now: () => new Date(),
      finalizeStaleRuns: ({ now }) =>
        finalizeStaleRuns({ now, ports: createDatabaseStaleRunPorts(db) }),
      runLightweightScan: ({ trigger, slot, now }) =>
        runLightweightScan({
          trigger,
          slot,
          now,
          deadlineMs: 240_000,
          concurrency: 3,
          ports: createDatabaseScanPorts(db, { adapters }),
        }),
      finalizeImmediateBatch: (scanRunId) => finalizeImmediateBatch(db, scanRunId),
      processNotificationOutbox: (now) => processNotificationOutbox(db, sender, now),
    })(request);
  } catch (error) {
    return safeErrorResponse(error);
  }
}

export async function handleDigestCron(request: Request): Promise<Response> {
  try {
    const { db, env, sender } = runtime();
    return await createDigestCronHandler({
      secret: env.CRON_SECRET,
      now: () => new Date(),
      finalizeStaleRuns: ({ now }) =>
        finalizeStaleRuns({ now, ports: createDatabaseStaleRunPorts(db) }),
      buildAndQueueDigest: (input) => buildAndQueueDigest(db, input),
      processNotificationOutbox: (now) => processNotificationOutbox(db, sender, now),
    })(request);
  } catch (error) {
    return safeErrorResponse(error);
  }
}
