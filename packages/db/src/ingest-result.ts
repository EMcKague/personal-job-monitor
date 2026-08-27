import { randomUUID } from "node:crypto";
import {
  IngestSummarySchema,
  ScrapeResultSchema,
  classifyMatch,
  isTrustedScrapeResult,
  normalizeScrapedJob,
  type IngestSummary,
  type NormalizedJob,
  type ScrapeResult,
} from "@job-monitor/core";
import { and, eq, gt, sql } from "drizzle-orm";
import type { Database } from "./client";
import type { SourceWithCompany } from "./company-source-repository";
import {
  findJobByIdentity,
  findFallbackJobByCanonicalUrl,
  insertJob,
  insertJobEvent,
  insertJobVersion,
  listActiveUnobservedJobs,
  lockSourceForJobIngestion,
  markJobInactive,
  promoteFallbackJob,
  updateObservedJob,
  type JobTransaction,
  type NewJobVersion,
} from "./job-repository";
import type { RecordSourceScanInput } from "./scan-repository";
import {
  companies,
  jobEvents,
  scanRuns,
  sourceScans,
  sources,
  type Job,
  type Source,
  type SourceScan,
  type SourceStatus,
} from "./schema";

export type IngestScrapeResultInput = {
  scanRunId: string;
  sourceScanId: string;
  source: SourceWithCompany;
  result: ScrapeResult;
  observedAt: Date;
};

export type IngestScrapeResultWithSourceScanInput = Omit<
  IngestScrapeResultInput,
  "sourceScanId"
> & {
  sourceScan: Omit<RecordSourceScanInput, "scanRunId" | "sourceId">;
};

export type BrowserIngestionConflictCode =
  "scan_not_found" | "scan_not_browser" | "scan_already_finalized" | "source_lease_inactive";

export class BrowserIngestionConflictError extends Error {
  constructor(readonly code: BrowserIngestionConflictCode) {
    super(`browser ingestion conflict: ${code}`);
    this.name = "BrowserIngestionConflictError";
  }
}

export type BrowserHealthTransitionInput = {
  currentStatus: SourceStatus;
  consecutiveFailures: number;
  consecutiveBudgetFailures: number;
  outcome: "success" | "failure" | "policy" | "budget";
};

export type BrowserHealthTransition = (input: BrowserHealthTransitionInput) => {
  status: SourceStatus;
  consecutiveFailures: number;
  consecutiveBudgetFailures: number;
};

export type BrowserScrapeOutcomeInput = {
  scanRunId: string;
  sourceId: string;
  result: ScrapeResult;
  observedAt: Date;
  transitionHealth: BrowserHealthTransition;
};

export type BrowserScrapeSettlement =
  | { outcome: "accepted"; sourceScan: SourceScan; summary: IngestSummary }
  | { outcome: "failed"; sourceScan: SourceScan };

const browserTerminalFailureMarker = {
  __jobMonitorInternal: {
    type: "browser_ingestion_terminal_failure",
    version: 1,
  },
} as const;
const browserPolicyDiagnostics = new Set([
  "browser_blocked",
  "captcha_detected",
  "policy_disallowed",
]);

function currentJobValues(input: IngestScrapeResultInput, job: NormalizedJob) {
  const classification = classifyMatch(job.title, input.source.company.kind);
  return {
    sourceId: input.source.id,
    companyId: input.source.company.id,
    sourceJobId: job.sourceJobId,
    canonicalUrl: job.canonicalUrl,
    title: job.title,
    titleFamily: classification.family,
    seniority: classification.seniority,
    matchCategory: classification.category,
    matchReasons: classification.reasons,
    locations: job.locations,
    remoteStatus: job.remoteStatus,
    compensationMin: job.compensation?.minimum ?? null,
    compensationMax: job.compensation?.maximum ?? null,
    compensationCurrency: job.compensation?.currency ?? null,
    compensationInterval: job.compensation?.interval ?? null,
    compensationText: job.compensationText,
    descriptionHtml: job.descriptionHtml,
    descriptionText: job.descriptionText,
    minimumRequirements: job.minimumRequirements,
    preferredQualifications: job.preferredQualifications,
    qualificationConfidence: job.qualificationConfidence,
    contentHash: job.contentHash,
    sourcePostedAt: job.sourcePostedAt ? new Date(job.sourcePostedAt) : null,
    sourceUpdatedAt: job.sourceUpdatedAt ? new Date(job.sourceUpdatedAt) : null,
    sourceValidThrough: job.sourceValidThrough ? new Date(job.sourceValidThrough) : null,
  };
}

function versionValues(
  input: IngestScrapeResultInput,
  jobId: string,
  normalized: NormalizedJob,
): NewJobVersion {
  return {
    jobId,
    sourceScanId: input.sourceScanId,
    contentHash: normalized.contentHash,
    locations: normalized.locations,
    compensationMin: normalized.compensation?.minimum ?? null,
    compensationMax: normalized.compensation?.maximum ?? null,
    compensationCurrency: normalized.compensation?.currency ?? null,
    compensationInterval: normalized.compensation?.interval ?? null,
    compensationText: normalized.compensationText,
    descriptionHtml: normalized.descriptionHtml,
    descriptionText: normalized.descriptionText,
    minimumRequirements: normalized.minimumRequirements,
    preferredQualifications: normalized.preferredQualifications,
    qualificationConfidence: normalized.qualificationConfidence,
    sourcePostedAt: normalized.sourcePostedAt ? new Date(normalized.sourcePostedAt) : null,
    sourceUpdatedAt: normalized.sourceUpdatedAt ? new Date(normalized.sourceUpdatedAt) : null,
    sourceValidThrough: normalized.sourceValidThrough
      ? new Date(normalized.sourceValidThrough)
      : null,
    observedAt: input.observedAt,
  };
}

async function addEvent(
  tx: JobTransaction,
  input: IngestScrapeResultInput,
  job: Job,
  eventType: "discovered" | "updated" | "inactivated" | "reactivated",
) {
  return insertJobEvent(tx, {
    scanRunId: input.scanRunId,
    sourceScanId: input.sourceScanId,
    jobId: job.id,
    eventType,
    matchCategory: job.matchCategory,
    createdAt: input.observedAt,
  });
}

async function ingestScrapeResultInTransaction(
  tx: JobTransaction,
  input: IngestScrapeResultInput,
): Promise<IngestSummary> {
  const result = ScrapeResultSchema.parse(input.result);
  if (result.sourceId !== input.source.id) {
    throw new Error(`scrape result source mismatch: ${result.sourceId}`);
  }
  const normalizedJobs = result.jobs.map(normalizeScrapedJob);
  await lockSourceForJobIngestion(tx, input.source.id);
  const summary: IngestSummary = {
    discovered: 0,
    updated: 0,
    inactivated: 0,
    reactivated: 0,
    newApplyNowJobIds: [],
    newGoalJobIds: [],
  };
  const observedJobIds: string[] = [];
  let discoveredMatch = false;

  for (const normalized of normalizedJobs) {
    const values = currentJobValues(input, normalized);
    let pendingPromotion: string | null = null;
    let stored = await findJobByIdentity(tx, {
      sourceId: input.source.id,
      sourceJobId: normalized.sourceJobId,
      canonicalUrl: normalized.canonicalUrl,
    });

    if (!stored && normalized.sourceJobId) {
      const fallback = await findFallbackJobByCanonicalUrl(tx, {
        sourceId: input.source.id,
        canonicalUrl: normalized.canonicalUrl,
      });
      if (fallback) {
        stored = fallback;
        pendingPromotion = normalized.sourceJobId;
      }
    }

    if (!stored) {
      const candidateId = randomUUID();
      stored = await insertJob(tx, {
        id: candidateId,
        ...values,
        firstSeenAt: input.observedAt,
        lastSeenAt: input.observedAt,
        inactiveAt: null,
        active: true,
        createdAt: input.observedAt,
        updatedAt: input.observedAt,
      });
      if (stored.id === candidateId) {
        await insertJobVersion(tx, versionValues(input, stored.id, normalized));
        const event = await addEvent(tx, input, stored, "discovered");
        if (event.created) {
          summary.discovered += 1;
          if (stored.matchCategory === "apply_now") {
            summary.newApplyNowJobIds.push(stored.id);
            discoveredMatch = true;
          } else if (stored.matchCategory === "goal") {
            summary.newGoalJobIds.push(stored.id);
            discoveredMatch = true;
          }
        }
        observedJobIds.push(stored.id);
        continue;
      }
    }

    const stateWatermark =
      stored.inactiveAt && stored.inactiveAt > stored.lastSeenAt
        ? stored.inactiveAt
        : stored.lastSeenAt;
    const contentChanged = stored.contentHash !== normalized.contentHash;
    if (input.observedAt < stateWatermark) {
      if (contentChanged) {
        await insertJobVersion(tx, versionValues(input, stored.id, normalized));
      }
      observedJobIds.push(stored.id);
      continue;
    }

    if (pendingPromotion) {
      stored = await promoteFallbackJob(tx, {
        jobId: stored.id,
        sourceJobId: pendingPromotion,
      });
    }
    const wasInactive = !stored.active;
    stored = await updateObservedJob(tx, stored.id, {
      ...values,
      lastSeenAt: input.observedAt,
      inactiveAt: null,
      active: true,
      updatedAt: input.observedAt,
    });

    if (contentChanged) {
      await insertJobVersion(tx, versionValues(input, stored.id, normalized));
      if ((await addEvent(tx, input, stored, "updated")).created) {
        summary.updated += 1;
      }
    }
    if (wasInactive && (await addEvent(tx, input, stored, "reactivated")).created) {
      summary.reactivated += 1;
    }
    observedJobIds.push(stored.id);
  }

  if (isTrustedScrapeResult(result)) {
    const missing = await listActiveUnobservedJobs(tx, {
      sourceId: input.source.id,
      observedJobIds,
      observedAt: input.observedAt,
    });
    for (const job of missing) {
      await markJobInactive(tx, { jobId: job.id, at: input.observedAt });
      if ((await addEvent(tx, input, job, "inactivated")).created) {
        summary.inactivated += 1;
      }
    }
  }

  if (discoveredMatch) {
    await tx
      .update(sources)
      .set({
        lastMatchAt: sql`greatest(coalesce(${sources.lastMatchAt}, ${input.observedAt.toISOString()}::timestamptz), ${input.observedAt.toISOString()}::timestamptz)`,
        updatedAt: sql`greatest(${sources.updatedAt}, ${input.observedAt.toISOString()}::timestamptz)`,
      })
      .where(eq(sources.id, input.source.id));
  }

  return IngestSummarySchema.parse(summary);
}

export async function ingestScrapeResult(
  db: Database,
  input: IngestScrapeResultInput,
): Promise<IngestSummary> {
  return db.transaction((tx) => ingestScrapeResultInTransaction(tx, input));
}

export async function ingestScrapeResultWithSourceScan(
  db: Database,
  input: IngestScrapeResultWithSourceScanInput,
): Promise<{ sourceScan: SourceScan; summary: IngestSummary }> {
  return db.transaction((tx) => ingestScrapeResultWithSourceScanInTransaction(tx, input));
}

export async function ingestScrapeResultWithSourceScanInTransaction(
  tx: JobTransaction,
  input: IngestScrapeResultWithSourceScanInput,
): Promise<{ sourceScan: SourceScan; summary: IngestSummary }> {
  const [sourceScan] = await tx
    .insert(sourceScans)
    .values({
      ...input.sourceScan,
      scanRunId: input.scanRunId,
      sourceId: input.source.id,
    })
    .returning();
  if (!sourceScan) throw new Error(`source scan could not be created: ${input.source.id}`);
  const summary = await ingestScrapeResultInTransaction(tx, {
    scanRunId: input.scanRunId,
    sourceScanId: sourceScan.id,
    source: input.source,
    result: input.result,
    observedAt: input.observedAt,
  });
  return { sourceScan, summary };
}

export async function ingestBrowserScrapeResultInTransaction(
  tx: JobTransaction,
  input: IngestScrapeResultWithSourceScanInput,
): Promise<{ sourceScan: SourceScan; summary: IngestSummary }> {
  const [run] = await tx
    .select({ runtime: scanRuns.runtime, status: scanRuns.status })
    .from(scanRuns)
    .where(eq(scanRuns.id, input.scanRunId))
    .limit(1)
    .for("update");
  if (!run) throw new BrowserIngestionConflictError("scan_not_found");
  if (run.runtime !== "github_actions") {
    throw new BrowserIngestionConflictError("scan_not_browser");
  }
  if (run.status !== "running") {
    throw new BrowserIngestionConflictError("scan_already_finalized");
  }

  const [leased] = await tx
    .select({ id: sources.id })
    .from(sources)
    .where(
      and(
        eq(sources.id, input.source.id),
        eq(sources.leaseOwner, input.scanRunId),
        gt(sources.leaseExpiresAt, input.observedAt),
      ),
    )
    .limit(1)
    .for("update");
  if (!leased) throw new BrowserIngestionConflictError("source_lease_inactive");

  return ingestScrapeResultWithSourceScanInTransaction(tx, input);
}

export async function ingestBrowserScrapeResultWithSourceScan(
  db: Database,
  input: IngestScrapeResultWithSourceScanInput,
): Promise<{ sourceScan: SourceScan; summary: IngestSummary }> {
  return db.transaction((tx) => ingestBrowserScrapeResultInTransaction(tx, input));
}

function browserHealthOutcome(result: ScrapeResult): BrowserHealthTransitionInput["outcome"] {
  if (isTrustedScrapeResult(result)) return "success";
  if (result.diagnostics.some(({ category }) => browserPolicyDiagnostics.has(category))) {
    return "policy";
  }
  if (result.diagnostics.some(({ category }) => category === "time_budget_exceeded")) {
    return "budget";
  }
  return "failure";
}

function transitionBrowserHealth(
  source: Source,
  outcome: BrowserHealthTransitionInput["outcome"],
  transition: BrowserHealthTransition,
) {
  return transition({
    currentStatus: source.status,
    consecutiveFailures: source.consecutiveFailures,
    consecutiveBudgetFailures: source.consecutiveBudgetFailures,
    outcome,
  });
}

function browserSourceScanValues(
  input: BrowserScrapeOutcomeInput,
  source: Source,
  health: ReturnType<BrowserHealthTransition>,
  options: { complete: boolean; diagnostics: unknown[] },
) {
  const startedAt = new Date(input.result.startedAt);
  const finishedAt = new Date(input.result.finishedAt);
  return {
    scanRunId: input.scanRunId,
    sourceId: source.id,
    adapterType: source.adapterType,
    startedAt,
    finishedAt,
    durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
    observedCount: input.result.jobs.length,
    complete: options.complete,
    status: health.status,
    diagnostics: options.diagnostics,
  };
}

function isBrowserTerminalFailureMarker(diagnostic: unknown): boolean {
  if (
    typeof diagnostic !== "object" ||
    diagnostic === null ||
    !("__jobMonitorInternal" in diagnostic)
  ) {
    return false;
  }
  const marker = diagnostic.__jobMonitorInternal;
  return (
    typeof marker === "object" &&
    marker !== null &&
    "type" in marker &&
    marker.type === browserTerminalFailureMarker.__jobMonitorInternal.type &&
    "version" in marker &&
    marker.version === browserTerminalFailureMarker.__jobMonitorInternal.version
  );
}

function isBrowserTerminalFailure(sourceScan: SourceScan): boolean {
  return sourceScan.diagnostics.some(isBrowserTerminalFailureMarker);
}

async function durableIngestSummary(
  tx: JobTransaction,
  sourceScanId: string,
): Promise<IngestSummary> {
  const events = await tx
    .select({
      eventType: jobEvents.eventType,
      matchCategory: jobEvents.matchCategory,
      jobId: jobEvents.jobId,
    })
    .from(jobEvents)
    .where(eq(jobEvents.sourceScanId, sourceScanId))
    .orderBy(jobEvents.eventType, jobEvents.jobId);
  const summary: IngestSummary = {
    discovered: 0,
    updated: 0,
    inactivated: 0,
    reactivated: 0,
    newApplyNowJobIds: [],
    newGoalJobIds: [],
  };
  for (const event of events) {
    summary[event.eventType] += 1;
    if (event.eventType !== "discovered") continue;
    if (event.matchCategory === "apply_now") {
      summary.newApplyNowJobIds.push(event.jobId);
    } else if (event.matchCategory === "goal") {
      summary.newGoalJobIds.push(event.jobId);
    }
  }
  summary.newApplyNowJobIds.sort();
  summary.newGoalJobIds.sort();
  return IngestSummarySchema.parse(summary);
}

async function durableBrowserSettlement(
  tx: JobTransaction,
  sourceScan: SourceScan,
): Promise<BrowserScrapeSettlement> {
  if (isBrowserTerminalFailure(sourceScan)) return { outcome: "failed", sourceScan };
  return {
    outcome: "accepted",
    sourceScan,
    summary: await durableIngestSummary(tx, sourceScan.id),
  };
}

async function lockBrowserOutcomeRows(tx: JobTransaction, input: BrowserScrapeOutcomeInput) {
  const [run] = await tx
    .select({ runtime: scanRuns.runtime, status: scanRuns.status })
    .from(scanRuns)
    .where(eq(scanRuns.id, input.scanRunId))
    .limit(1)
    .for("update");
  if (!run) throw new BrowserIngestionConflictError("scan_not_found");
  if (run.runtime !== "github_actions") {
    throw new BrowserIngestionConflictError("scan_not_browser");
  }

  const [source] = await tx
    .select()
    .from(sources)
    .where(eq(sources.id, input.sourceId))
    .limit(1)
    .for("update");
  if (!source) throw new BrowserIngestionConflictError("source_lease_inactive");

  const [existing] = await tx
    .select()
    .from(sourceScans)
    .where(
      and(eq(sourceScans.scanRunId, input.scanRunId), eq(sourceScans.sourceId, input.sourceId)),
    )
    .limit(1);
  return { run, source, existing };
}

function requireLiveBrowserFence(
  rows: Awaited<ReturnType<typeof lockBrowserOutcomeRows>>,
  input: BrowserScrapeOutcomeInput,
) {
  if (rows.run.status !== "running") {
    throw new BrowserIngestionConflictError("scan_already_finalized");
  }
  if (
    rows.source.leaseOwner !== input.scanRunId ||
    rows.source.leaseExpiresAt === null ||
    rows.source.leaseExpiresAt.getTime() <= input.observedAt.getTime()
  ) {
    throw new BrowserIngestionConflictError("source_lease_inactive");
  }
}

async function sourceWithCompany(tx: JobTransaction, source: Source): Promise<SourceWithCompany> {
  const [company] = await tx
    .select()
    .from(companies)
    .where(eq(companies.id, source.companyId))
    .limit(1);
  if (!company) throw new Error(`company not found for browser source: ${source.id}`);
  return { ...source, company };
}

async function applyAcceptedSourceOutcome(
  tx: JobTransaction,
  input: BrowserScrapeOutcomeInput,
  source: Source,
  health: ReturnType<BrowserHealthTransition>,
  trusted: boolean,
): Promise<void> {
  const [updated] = await tx
    .update(sources)
    .set({
      status: health.status,
      consecutiveFailures: health.consecutiveFailures,
      consecutiveBudgetFailures: health.consecutiveBudgetFailures,
      lastAttemptedAt: new Date(input.result.startedAt),
      ...(trusted
        ? { lastSucceededAt: input.observedAt, lastJobCount: input.result.jobs.length }
        : {}),
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: sql`greatest(${sources.updatedAt}, ${input.observedAt.toISOString()}::timestamptz)`,
    })
    .where(
      and(
        eq(sources.id, source.id),
        eq(sources.leaseOwner, input.scanRunId),
        gt(sources.leaseExpiresAt, input.observedAt),
      ),
    )
    .returning({ id: sources.id });
  if (!updated) throw new BrowserIngestionConflictError("source_lease_inactive");
}

export async function ingestBrowserScrapeOutcomeInTransaction(
  tx: JobTransaction,
  input: BrowserScrapeOutcomeInput,
): Promise<BrowserScrapeSettlement> {
  const result = ScrapeResultSchema.parse(input.result);
  if (result.sourceId !== input.sourceId) {
    throw new Error(`scrape result source mismatch: ${result.sourceId}`);
  }
  const rows = await lockBrowserOutcomeRows(tx, { ...input, result });
  if (rows.existing) return durableBrowserSettlement(tx, rows.existing);
  requireLiveBrowserFence(rows, input);

  const trusted = isTrustedScrapeResult(result);
  const health = transitionBrowserHealth(
    rows.source,
    browserHealthOutcome(result),
    input.transitionHealth,
  );
  const [createdSourceScan] = await tx
    .insert(sourceScans)
    .values(
      browserSourceScanValues({ ...input, result }, rows.source, health, {
        complete: trusted,
        diagnostics: result.diagnostics,
      }),
    )
    .returning();
  if (!createdSourceScan) {
    throw new Error(`browser source scan could not be created: ${input.sourceId}`);
  }
  const source = await sourceWithCompany(tx, rows.source);
  await ingestScrapeResultInTransaction(tx, {
    scanRunId: input.scanRunId,
    sourceScanId: createdSourceScan.id,
    source,
    result,
    observedAt: input.observedAt,
  });
  await applyAcceptedSourceOutcome(tx, { ...input, result }, rows.source, health, trusted);
  return {
    outcome: "accepted",
    sourceScan: createdSourceScan,
    summary: await durableIngestSummary(tx, createdSourceScan.id),
  };
}

export async function ingestBrowserScrapeOutcome(
  db: Database,
  input: BrowserScrapeOutcomeInput,
): Promise<BrowserScrapeSettlement> {
  return db.transaction((tx) => ingestBrowserScrapeOutcomeInTransaction(tx, input));
}

export async function recordBrowserScrapeFailureInTransaction(
  tx: JobTransaction,
  input: BrowserScrapeOutcomeInput,
): Promise<BrowserScrapeSettlement> {
  const result = ScrapeResultSchema.parse(input.result);
  if (result.sourceId !== input.sourceId) {
    throw new Error(`scrape result source mismatch: ${result.sourceId}`);
  }
  const rows = await lockBrowserOutcomeRows(tx, { ...input, result });
  if (rows.existing) return durableBrowserSettlement(tx, rows.existing);
  requireLiveBrowserFence(rows, input);

  const health = transitionBrowserHealth(rows.source, "failure", input.transitionHealth);
  const [createdSourceScan] = await tx
    .insert(sourceScans)
    .values(
      browserSourceScanValues({ ...input, result }, rows.source, health, {
        complete: false,
        diagnostics: [
          ...result.diagnostics,
          {
            category: "unexpected_error",
            message: "Browser ingestion failed",
            retryable: true,
          },
          browserTerminalFailureMarker,
        ],
      }),
    )
    .returning();
  if (!createdSourceScan) {
    throw new Error(`browser failure source scan could not be created: ${input.sourceId}`);
  }
  await applyAcceptedSourceOutcome(tx, { ...input, result }, rows.source, health, false);
  return { outcome: "failed", sourceScan: createdSourceScan };
}

export async function recordBrowserScrapeFailure(
  db: Database,
  input: BrowserScrapeOutcomeInput,
): Promise<BrowserScrapeSettlement> {
  return db.transaction((tx) => recordBrowserScrapeFailureInTransaction(tx, input));
}
