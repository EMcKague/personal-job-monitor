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
import { scanRuns, sourceScans, sources, type Job, type SourceScan } from "./schema";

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

async function ingestScrapeResultWithSourceScanInTransaction(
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
