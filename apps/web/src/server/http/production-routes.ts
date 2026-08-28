import { randomUUID } from "node:crypto";
import {
  createAshbyAdapter,
  createGreenhouseAdapter,
  createLeverAdapter,
  createSafeFetch,
  createStaticHtmlAdapter,
} from "@job-monitor/adapters";
import { parseWebEnv, type WebEnv } from "@job-monitor/config";
import { LIGHTWEIGHT_MAX_CONCURRENCY, LIGHTWEIGHT_SCAN_BUDGET_MS } from "@job-monitor/core";
import {
  completeBrowserScanRun,
  createDatabase,
  createScanRun,
  leaseSources,
  replayBrowserSourceAssignments,
  type Database,
} from "@job-monitor/db";
import { createResendSender, type EmailSender } from "@job-monitor/email";
import { createAdapterRegistry, type AdapterRegistry } from "../adapter-registry";
import { createE2eServerRuntime } from "../e2e-runtime";
import { resolveHost } from "../resolve-host";
import {
  createDatabaseScanPorts,
  createDatabaseStaleRunPorts,
} from "../services/database-scan-ports";
import { processBrowserScrapeResult } from "../services/browser-ingestion";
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
import { UnauthorizedRequestError, requireBearer } from "./authorization";
import { safeErrorResponse } from "./responses";

type WebRuntime = {
  db: Database;
} & WebServices;

type WebServices = {
  env: WebEnv;
  sender: EmailSender;
  adapters: AdapterRegistry;
  now(): Date;
};

let cachedRuntime: WebRuntime | undefined;
let cachedServices: WebServices | undefined;

type BearerSecretName = "CRON_SECRET" | "SCRAPER_INGEST_SECRET";

const invalidConfiguredSecret = "invalid-server-bearer-configuration";

async function withProductionBearer(
  request: Request,
  name: BearerSecretName,
  authorized: () => Promise<Response>,
): Promise<Response> {
  const configured = process.env[name];
  const validConfiguration = typeof configured === "string" && configured.length >= 32;
  try {
    requireBearer(request, validConfiguration ? configured : invalidConfiguredSecret);
    if (!validConfiguration) throw new UnauthorizedRequestError();
  } catch (error) {
    return safeErrorResponse(error);
  }

  try {
    return await authorized();
  } catch (error) {
    return safeErrorResponse(error);
  }
}

function services(): WebServices {
  if (cachedServices) return cachedServices;
  const env = parseWebEnv(process.env);
  const e2eRuntime = createE2eServerRuntime(process.env);
  const safeFetch = e2eRuntime?.fetch ?? createSafeFetch({ resolve: resolveHost });
  cachedServices = {
    env,
    sender: e2eRuntime?.sender ?? createResendSender(env.RESEND_API_KEY),
    adapters: createAdapterRegistry([
      createGreenhouseAdapter(safeFetch),
      createLeverAdapter(safeFetch),
      createAshbyAdapter(safeFetch),
      createStaticHtmlAdapter(safeFetch),
    ]),
    now: e2eRuntime?.now ?? (() => new Date()),
  };
  return cachedServices;
}

function runtime(): WebRuntime {
  if (cachedRuntime) return cachedRuntime;
  const shared = services();
  cachedRuntime = {
    ...shared,
    db: createDatabase(shared.env.DATABASE_URL),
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

async function isScanRunTerminal(db: Database, scanRunId: string): Promise<boolean> {
  const run = await db.query.scanRuns.findFirst({
    columns: { status: true },
    where: (table, { eq }) => eq(table.id, scanRunId),
  });
  if (!run) throw new Error(`scan run not found: ${scanRunId}`);
  return run.status !== "running";
}

export async function handleScraperSources(request: Request): Promise<Response> {
  return withProductionBearer(request, "SCRAPER_INGEST_SECRET", async () => {
    const { db, env, now } = runtime();
    return await createScraperSourcesHandler({
      secret: env.SCRAPER_INGEST_SECRET,
      now,
      randomId: randomUUID,
      createScanRun: (input) => createScanRun(db, input),
      leaseSources: (input) => leaseSources(db, input),
      replaySources: (input) => replayBrowserSourceAssignments(db, input),
    })(request);
  });
}

export async function handleScraperIngest(request: Request): Promise<Response> {
  return withProductionBearer(request, "SCRAPER_INGEST_SECRET", async () => {
    const { db, env, now } = runtime();
    return await createScraperIngestHandler({
      secret: env.SCRAPER_INGEST_SECRET,
      now,
      processBrowserResult: (input) => processBrowserScrapeResult(db, input),
    })(request);
  });
}

export async function handleScraperComplete(request: Request): Promise<Response> {
  return withProductionBearer(request, "SCRAPER_INGEST_SECRET", async () => {
    const { db, env, sender, now } = runtime();
    return await createScraperCompleteHandler({
      secret: env.SCRAPER_INGEST_SECRET,
      now,
      completeScanRun: ({ scanRunId, finishedAt }) =>
        completeBrowserScanRun(db, { id: scanRunId, finishedAt }),
      finalizeImmediateBatch: (scanRunId) => finalizeImmediateBatch(db, scanRunId),
      hasImmediateNotification: (scanRunId) => hasImmediateNotification(db, scanRunId),
      processNotificationOutbox: (now) => processNotificationOutbox(db, sender, now),
    })(request);
  });
}

export async function handleLightweightCron(request: Request): Promise<Response> {
  return withProductionBearer(request, "CRON_SECRET", async () => {
    const { env, sender, adapters, now } = services();
    const db = createDatabase(env.DATABASE_URL);
    try {
      return await createLightweightCronHandler({
        secret: env.CRON_SECRET,
        now,
        finalizeStaleRuns: ({ now }) =>
          finalizeStaleRuns({ now, ports: createDatabaseStaleRunPorts(db) }),
        runLightweightScan: ({ trigger, slot, now, signal, lifecycleSignal }) =>
          runLightweightScan({
            trigger,
            slot,
            now,
            signal,
            deadlineMs: LIGHTWEIGHT_SCAN_BUDGET_MS,
            concurrency: LIGHTWEIGHT_MAX_CONCURRENCY,
            ports: createDatabaseScanPorts(db, { adapters, lifecycleSignal }),
          }),
        isScanRunTerminal: (scanRunId) => isScanRunTerminal(db, scanRunId),
        finalizeImmediateBatch: (scanRunId) => finalizeImmediateBatch(db, scanRunId),
        processNotificationOutbox: (now, options) =>
          processNotificationOutbox(db, sender, now, undefined, options?.signal),
      })(request);
    } finally {
      await db.$client.end({ timeout: 0 });
    }
  });
}

export async function handleDigestCron(request: Request): Promise<Response> {
  return withProductionBearer(request, "CRON_SECRET", async () => {
    const { db, env, sender, now } = runtime();
    return await createDigestCronHandler({
      secret: env.CRON_SECRET,
      now,
      finalizeStaleRuns: ({ now }) =>
        finalizeStaleRuns({ now, ports: createDatabaseStaleRunPorts(db) }),
      buildAndQueueDigest: (input) => buildAndQueueDigest(db, input),
      processNotificationOutbox: (now) => processNotificationOutbox(db, sender, now),
    })(request);
  });
}
