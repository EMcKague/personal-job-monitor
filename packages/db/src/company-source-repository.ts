import { and, eq, gt, inArray, isNull, lte, notExists, or, sql, type SQL } from "drizzle-orm";
import { BROWSER_ASSIGNMENT_LEASE_MS, BROWSER_WORK_BUDGET_MS } from "@job-monitor/core";
import type { Database } from "./client";
import { BrowserIngestionConflictError } from "./ingest-result";
import {
  companies,
  scanRuns,
  sourceScans,
  sources,
  type Company,
  type CompanyKind,
  type Source,
  type SourceRuntime,
  type SourceStatus,
} from "./schema";

export type CreateSourceInput = {
  companyId: string;
  name: string;
  url: string;
  adapterType: string;
  runtime: SourceRuntime;
  detectedAdapterType?: string;
  detectedRuntime?: SourceRuntime;
  adapterConfig?: Record<string, unknown>;
  adapterVersion?: string | null;
  classificationDiagnostics?: unknown[];
  adapterOverrideType?: string | null;
  runtimeOverride?: SourceRuntime | null;
  status?: SourceStatus;
  active?: boolean;
};

export type UpdateSourceInput = Partial<
  Pick<
    Source,
    | "name"
    | "url"
    | "detectedAdapterType"
    | "detectedRuntime"
    | "adapterType"
    | "adapterConfig"
    | "adapterVersion"
    | "runtime"
    | "classificationDiagnostics"
    | "adapterOverrideType"
    | "runtimeOverride"
    | "status"
    | "active"
    | "lastAttemptedAt"
    | "lastSucceededAt"
    | "lastMatchAt"
    | "lastJobCount"
    | "consecutiveFailures"
    | "consecutiveBudgetFailures"
    | "leaseOwner"
    | "leaseExpiresAt"
  >
>;

export type SourceFilters = {
  companyId?: string;
  runtime?: SourceRuntime;
  status?: SourceStatus;
  active?: boolean;
  archived?: boolean;
};

export type SourceWithCompany = Source & { company: Company };

export type LeaseSourcesInput = {
  runtime: SourceRuntime;
  scanRunId: string;
  requestedSourceId?: string;
  limit: number;
  now: Date;
  leaseMs: number;
};

export type ReplayBrowserSourceAssignmentsInput = Omit<LeaseSourcesInput, "runtime">;

export async function findSourceWithCompanyById(
  db: Database,
  id: string,
): Promise<SourceWithCompany | null> {
  const [row] = await db
    .select({ source: sources, company: companies })
    .from(sources)
    .innerJoin(companies, eq(sources.companyId, companies.id))
    .where(and(eq(sources.id, id), isNull(sources.archivedAt), isNull(companies.archivedAt)))
    .limit(1);
  return row ? { ...row.source, company: row.company } : null;
}

export async function lockSourceWithCompanyById(
  db: Database,
  id: string,
): Promise<SourceWithCompany | null> {
  const [source] = await db
    .select()
    .from(sources)
    .where(and(eq(sources.id, id), isNull(sources.archivedAt)))
    .limit(1)
    .for("update");
  if (!source) return null;

  const [company] = await db
    .select()
    .from(companies)
    .where(and(eq(companies.id, source.companyId), isNull(companies.archivedAt)))
    .limit(1);
  return company ? { ...source, company } : null;
}

export async function normalizeSourceUrl(db: Database, url: string): Promise<string> {
  const [raw] = await db.execute(sql`select normalize_source_url(${url}) as url`);
  const row = raw as { url?: unknown } | undefined;
  if (typeof row?.url !== "string") {
    throw new Error("source URL normalization returned no row");
  }
  return row.url;
}

export async function findSourceWithCompanyByUrl(
  db: Database,
  url: string,
): Promise<SourceWithCompany | null> {
  const [row] = await db
    .select({ source: sources, company: companies })
    .from(sources)
    .innerJoin(companies, eq(sources.companyId, companies.id))
    .where(
      and(
        isNull(sources.archivedAt),
        isNull(companies.archivedAt),
        sql`${sources.url} = normalize_source_url(${url})`,
      ),
    )
    .limit(1);
  return row ? { ...row.source, company: row.company } : null;
}

/** Serializes one canonical URL identity for the lifetime of the caller's transaction. */
export async function lockSourceUrlIdentity(db: Database, url: string): Promise<void> {
  await db.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(normalize_source_url(${url}), 0))`,
  );
}

function normalizedCompanyName(name: string): string {
  return name.trim().replace(/\s+/g, " ");
}

export async function createCompany(
  db: Database,
  input: { name: string; kind: CompanyKind; notes?: string | null },
): Promise<Company> {
  const name = normalizedCompanyName(input.name);
  const [created] = await db
    .insert(companies)
    .values({ name, kind: input.kind, notes: input.notes ?? null })
    .onConflictDoNothing()
    .returning();
  if (created) return created;

  const [existing] = await db
    .select()
    .from(companies)
    .where(
      and(
        isNull(companies.archivedAt),
        sql`lower(regexp_replace(btrim(${companies.name}), '\\s+', ' ', 'g')) = lower(${name})`,
      ),
    )
    .limit(1);
  if (!existing) throw new Error(`company identity conflict could not be reloaded: ${name}`);
  return existing;
}

export async function updateCompany(
  db: Database,
  id: string,
  patch: Partial<Pick<Company, "name" | "kind" | "notes">>,
): Promise<Company> {
  const [updated] = await db
    .update(companies)
    .set({
      ...patch,
      ...(patch.name === undefined ? {} : { name: normalizedCompanyName(patch.name) }),
      updatedAt: new Date(),
    })
    .where(and(eq(companies.id, id), isNull(companies.archivedAt)))
    .returning();
  if (!updated) throw new Error(`company not found: ${id}`);
  return updated;
}

export async function createSource(db: Database, input: CreateSourceInput): Promise<Source> {
  const [created] = await db
    .insert(sources)
    .values({
      companyId: input.companyId,
      name: input.name.trim(),
      url: input.url,
      detectedAdapterType: input.detectedAdapterType ?? input.adapterType,
      detectedRuntime: input.detectedRuntime ?? input.runtime,
      adapterType: input.adapterType,
      adapterConfig: input.adapterConfig ?? {},
      adapterVersion: input.adapterVersion ?? null,
      runtime: input.runtime,
      classificationDiagnostics: input.classificationDiagnostics ?? [],
      adapterOverrideType: input.adapterOverrideType ?? null,
      runtimeOverride: input.runtimeOverride ?? null,
      status: input.status ?? "healthy",
      active: input.active ?? true,
    })
    .onConflictDoNothing()
    .returning();
  if (created) return created;

  const [existing] = await db
    .select()
    .from(sources)
    .where(
      and(isNull(sources.archivedAt), sql`${sources.url} = normalize_source_url(${input.url})`),
    )
    .limit(1);
  if (!existing) throw new Error(`source identity conflict could not be reloaded: ${input.url}`);
  return existing;
}

export async function updateSource(
  db: Database,
  id: string,
  patch: UpdateSourceInput,
): Promise<Source> {
  const values = { ...patch, updatedAt: new Date() };
  const [updated] = await db.update(sources).set(values).where(eq(sources.id, id)).returning();
  if (!updated) throw new Error(`source not found: ${id}`);
  return updated;
}

export async function archiveSource(db: Database, id: string, at: Date): Promise<void> {
  const [archived] = await db
    .update(sources)
    .set({ active: false, archivedAt: at, leaseOwner: null, leaseExpiresAt: null, updatedAt: at })
    .where(eq(sources.id, id))
    .returning({ id: sources.id });
  if (!archived) throw new Error(`source not found: ${id}`);
}

export async function listSources(
  db: Database,
  filters: SourceFilters = {},
): Promise<SourceWithCompany[]> {
  const conditions: SQL[] = [];
  if (filters.companyId !== undefined) conditions.push(eq(sources.companyId, filters.companyId));
  if (filters.runtime !== undefined) conditions.push(eq(sources.runtime, filters.runtime));
  if (filters.status !== undefined) conditions.push(eq(sources.status, filters.status));
  if (filters.active !== undefined) conditions.push(eq(sources.active, filters.active));
  if (filters.archived !== undefined) {
    conditions.push(
      filters.archived ? sql`${sources.archivedAt} is not null` : isNull(sources.archivedAt),
    );
  }
  const rows = await db
    .select({ source: sources, company: companies })
    .from(sources)
    .innerJoin(companies, eq(sources.companyId, companies.id))
    .where(conditions.length === 0 ? undefined : and(...conditions));
  return rows.map(({ source, company }) => ({ ...source, company }));
}

export async function leaseSources(
  db: Database,
  input: LeaseSourcesInput,
): Promise<SourceWithCompany[]> {
  if (input.limit <= 0 || input.leaseMs <= 0) return [];
  return db.transaction(async (tx) => {
    const [durableRun] = await tx
      .select({ status: scanRuns.status })
      .from(scanRuns)
      .where(eq(scanRuns.id, input.scanRunId))
      .limit(1)
      .for("update");
    if (durableRun && durableRun.status !== "running") return [];

    const conditions = [
      eq(sources.runtime, input.runtime),
      eq(sources.active, true),
      isNull(sources.archivedAt),
      inArray(sources.status, ["healthy", "warning", "failing"]),
      or(isNull(sources.leaseExpiresAt), lte(sources.leaseExpiresAt, input.now)),
    ];
    if (input.requestedSourceId !== undefined) {
      conditions.push(eq(sources.id, input.requestedSourceId));
    }
    const selected = await tx
      .select({ id: sources.id })
      .from(sources)
      .where(and(...conditions))
      .orderBy(sources.createdAt, sources.id)
      .limit(input.requestedSourceId === undefined ? input.limit : 1)
      .for("update", { skipLocked: true });
    const ids = selected.map(({ id }) => id);
    if (ids.length > 0) {
      await tx
        .update(sources)
        .set({
          leaseOwner: input.scanRunId,
          leaseExpiresAt: new Date(input.now.getTime() + input.leaseMs),
          updatedAt: input.now,
        })
        .where(inArray(sources.id, ids));
    }
    if (durableRun) {
      const [owned] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(sources)
        .where(and(eq(sources.leaseOwner, input.scanRunId), gt(sources.leaseExpiresAt, input.now)));
      await tx
        .update(scanRuns)
        .set({ expectedSources: owned?.count ?? 0 })
        .where(and(eq(scanRuns.id, input.scanRunId), eq(scanRuns.status, "running")));
    }
    if (ids.length === 0) return [];

    const rows = await tx
      .select({ source: sources, company: companies })
      .from(sources)
      .innerJoin(companies, eq(sources.companyId, companies.id))
      .where(inArray(sources.id, ids));
    return rows.map(({ source, company }) => ({ ...source, company }));
  });
}

export async function replayBrowserSourceAssignments(
  db: Database,
  input: ReplayBrowserSourceAssignmentsInput,
): Promise<SourceWithCompany[]> {
  if (input.limit <= 0 || input.leaseMs <= 0) return [];
  return db.transaction(async (tx) => {
    const [run] = await tx
      .select({ runtime: scanRuns.runtime, status: scanRuns.status, startedAt: scanRuns.startedAt })
      .from(scanRuns)
      .where(eq(scanRuns.id, input.scanRunId))
      .limit(1)
      .for("update");
    if (!run) throw new BrowserIngestionConflictError("scan_not_found");
    if (run.runtime !== "github_actions") {
      throw new BrowserIngestionConflictError("scan_not_browser");
    }
    if (run.status !== "running") return [];
    const replayDeadline = run.startedAt.getTime() + BROWSER_WORK_BUDGET_MS;
    if (input.now.getTime() >= replayDeadline) return [];
    const leaseDeadline = new Date(run.startedAt.getTime() + BROWSER_ASSIGNMENT_LEASE_MS);
    const renewedUntil = new Date(
      Math.min(input.now.getTime() + input.leaseMs, leaseDeadline.getTime()),
    );

    const conditions = [
      eq(sources.leaseOwner, input.scanRunId),
      eq(sources.runtime, "github_actions"),
      eq(sources.active, true),
      isNull(sources.archivedAt),
      inArray(sources.status, ["healthy", "warning", "failing"]),
      notExists(
        tx
          .select({ value: sql<number>`1` })
          .from(sourceScans)
          .where(
            and(eq(sourceScans.scanRunId, input.scanRunId), eq(sourceScans.sourceId, sources.id)),
          ),
      ),
    ];
    if (input.requestedSourceId !== undefined) {
      conditions.push(eq(sources.id, input.requestedSourceId));
    }
    const selected = await tx
      .select({ id: sources.id })
      .from(sources)
      .where(and(...conditions))
      .orderBy(sources.createdAt, sources.id)
      .limit(input.requestedSourceId === undefined ? input.limit : 1)
      .for("update");
    const ids = selected.map(({ id }) => id);
    if (ids.length === 0) return [];

    await tx
      .update(sources)
      .set({
        leaseExpiresAt: renewedUntil,
        updatedAt: input.now,
      })
      .where(and(inArray(sources.id, ids), eq(sources.leaseOwner, input.scanRunId)));
    const rows = await tx
      .select({ source: sources, company: companies })
      .from(sources)
      .innerJoin(companies, eq(sources.companyId, companies.id))
      .where(inArray(sources.id, ids));
    const byId = new Map(rows.map(({ source, company }) => [source.id, { ...source, company }]));
    return ids.flatMap((id) => byId.get(id) ?? []);
  });
}

export async function releaseSourceLease(
  db: Database,
  sourceId: string,
  owner: string,
): Promise<void> {
  const [released] = await db
    .update(sources)
    .set({ leaseOwner: null, leaseExpiresAt: null, updatedAt: new Date() })
    .where(and(eq(sources.id, sourceId), eq(sources.leaseOwner, owner)))
    .returning({ id: sources.id });
  if (!released) throw new Error(`source lease not found for owner: ${sourceId}`);
}
