import type { DetectionResult } from "@job-monitor/adapters";
import {
  findSourceWithCompanyById,
  lockSourceUrlIdentity,
  lockSourceWithCompanyById,
  normalizeSourceUrl,
  updateCompany,
  updateSource,
  type Database,
  type Source,
  type SourceWithCompany,
} from "@job-monitor/db";
import { LIGHTWEIGHT_SCAN_BUDGET_MS, type ValidatedUrl } from "@job-monitor/core";
import type { ScanSummary } from "./run-lightweight-scan";

export type SourceDetectionDependencies = {
  db: Database;
  validateUrl(input: string): Promise<ValidatedUrl>;
  detect(input: string): Promise<DetectionResult>;
};

export type ManualSourceScanDependencies = {
  loadSource(sourceId: string): Promise<SourceWithCompany | null>;
  now(): Date;
  runScan(input: {
    trigger: "manual";
    slot: "manual";
    requestedSourceId: string;
    now: Date;
    deadlineMs: number;
    concurrency: number;
  }): Promise<ScanSummary>;
};

export type ManualSourceScanResult = {
  outcome: "busy" | "failed" | "succeeded";
  summary: ScanSummary;
};

export class SourceManagementConflictError extends Error {
  constructor(message = "Source is not available for this action") {
    super(message);
    this.name = "SourceManagementConflictError";
  }
}

function classificationState(detection: DetectionResult): {
  status: "healthy" | "unsupported";
  active: boolean;
} {
  return detection.adapterType === "unsupported"
    ? { status: "unsupported", active: false }
    : { status: "healthy", active: true };
}

function detectionPatch(detection: DetectionResult) {
  return {
    detectedAdapterType: detection.adapterType,
    detectedRuntime: detection.runtime,
    adapterType: detection.adapterType,
    runtime: detection.runtime,
    adapterConfig: detection.adapterConfig,
    classificationDiagnostics: detection.diagnostics,
    adapterOverrideType: null,
    runtimeOverride: null,
    ...classificationState(detection),
    consecutiveFailures: 0,
    consecutiveBudgetFailures: 0,
    leaseOwner: null,
    leaseExpiresAt: null,
  } as const;
}

async function requiredSource(db: Database, sourceId: string): Promise<SourceWithCompany> {
  const source = await findSourceWithCompanyById(db, sourceId);
  if (!source) throw new SourceManagementConflictError();
  return source;
}

async function requiredLockedSource(db: Database, sourceId: string): Promise<SourceWithCompany> {
  const source = await lockSourceWithCompanyById(db, sourceId);
  if (!source) throw new SourceManagementConflictError();
  return source;
}

export async function updateSourceFromUrlWithDependencies(
  input: {
    sourceId: string;
    companyName: string;
    companyKind: "standard" | "goal";
    sourceName: string;
    url: string;
  },
  dependencies: SourceDetectionDependencies,
): Promise<SourceWithCompany> {
  const existing = await requiredSource(dependencies.db, input.sourceId);
  const validated = await dependencies.validateUrl(input.url);
  const [originalUrl, url] = await Promise.all([
    normalizeSourceUrl(dependencies.db, existing.url),
    normalizeSourceUrl(dependencies.db, validated.url.toString()),
  ]);
  const changedUrl = url !== originalUrl;
  const detection = changedUrl ? await dependencies.detect(url) : null;

  return dependencies.db.transaction(async (transaction) => {
    const db = transaction as unknown as Database;
    if (changedUrl) {
      for (const identity of [...new Set([originalUrl, url])].sort()) {
        await lockSourceUrlIdentity(db, identity);
      }
    }
    const current = await requiredLockedSource(db, input.sourceId);
    if ((await normalizeSourceUrl(db, current.url)) !== originalUrl) {
      throw new SourceManagementConflictError("Source changed while detection was running");
    }
    await updateCompany(db, current.companyId, {
      name: input.companyName,
      kind: input.companyKind,
    });
    await updateSource(db, current.id, {
      name: input.sourceName.trim(),
      url,
      ...(detection === null ? {} : detectionPatch(detection)),
    });
    return requiredSource(db, current.id);
  });
}

export async function resetSourceClassificationWithDependencies(
  sourceId: string,
  dependencies: SourceDetectionDependencies,
): Promise<Source> {
  const source = await requiredSource(dependencies.db, sourceId);
  const validated = await dependencies.validateUrl(source.url);
  const originalUrl = await normalizeSourceUrl(dependencies.db, source.url);
  const detectionUrl = await normalizeSourceUrl(dependencies.db, validated.url.toString());
  const detection = await dependencies.detect(detectionUrl);
  return dependencies.db.transaction(async (transaction) => {
    const db = transaction as unknown as Database;
    const current = await requiredLockedSource(db, source.id);
    if ((await normalizeSourceUrl(db, current.url)) !== originalUrl) {
      throw new SourceManagementConflictError("Source changed while detection was running");
    }
    return updateSource(db, current.id, detectionPatch(detection));
  });
}

export async function applySourceOverride(
  db: Database,
  input: {
    sourceId: string;
    adapterType: string;
    runtime: "vercel" | "github_actions";
    adapterConfig: Record<string, unknown>;
  },
): Promise<Source> {
  const source = await requiredSource(db, input.sourceId);
  const mayActivate = source.status === "unsupported";
  return updateSource(db, source.id, {
    adapterType: input.adapterType,
    runtime: input.runtime,
    adapterConfig: input.adapterConfig,
    adapterOverrideType: input.adapterType,
    runtimeOverride: input.runtime,
    ...(mayActivate
      ? {
          status: "healthy" as const,
          active: true,
          consecutiveFailures: 0,
          consecutiveBudgetFailures: 0,
        }
      : {}),
    leaseOwner: null,
    leaseExpiresAt: null,
  });
}

export async function pauseSourceById(db: Database, sourceId: string): Promise<Source> {
  const source = await requiredSource(db, sourceId);
  return updateSource(db, source.id, {
    active: false,
    status: "paused",
    leaseOwner: null,
    leaseExpiresAt: null,
  });
}

export async function scanSourceNowWithDependencies(
  sourceId: string,
  dependencies: ManualSourceScanDependencies,
): Promise<ManualSourceScanResult> {
  const source = await dependencies.loadSource(sourceId);
  if (
    !source ||
    source.runtime !== "vercel" ||
    !source.active ||
    !(["healthy", "warning", "failing"] as const).includes(
      source.status as "healthy" | "warning" | "failing",
    )
  ) {
    throw new SourceManagementConflictError("Source is not eligible for a lightweight scan");
  }
  const summary = await dependencies.runScan({
    trigger: "manual",
    slot: "manual",
    requestedSourceId: source.id,
    now: dependencies.now(),
    deadlineMs: LIGHTWEIGHT_SCAN_BUDGET_MS,
    concurrency: 1,
  });
  if (summary.skipped || (summary.sourcesSucceeded === 0 && summary.sourcesFailed === 0)) {
    return { outcome: "busy", summary };
  }
  if (summary.sourcesSucceeded === 1 && summary.sourcesFailed === 0) {
    return { outcome: "succeeded", summary };
  }
  if (summary.sourcesSucceeded === 0 && summary.sourcesFailed === 1) {
    return { outcome: "failed", summary };
  }
  throw new SourceManagementConflictError("Manual scan returned an invalid source outcome");
}
