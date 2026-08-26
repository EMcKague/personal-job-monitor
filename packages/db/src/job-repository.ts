import type { ExtractTablesWithRelations } from "drizzle-orm";
import { and, eq, lte, notInArray, sql } from "drizzle-orm";
import type { PostgresJsTransaction } from "drizzle-orm/postgres-js";
import * as schema from "./schema";
import { jobEvents, jobs, jobVersions, sources, type Job } from "./schema";

export type JobTransaction = PostgresJsTransaction<
  typeof schema,
  ExtractTablesWithRelations<typeof schema>
>;

export type NewJob = typeof jobs.$inferInsert & {
  id: string;
  sourceId: string;
  sourceJobId: string | null;
  canonicalUrl: string;
};
export type ObservedJobPatch = Partial<
  Pick<
    Job,
    | "sourceId"
    | "companyId"
    | "sourceJobId"
    | "canonicalUrl"
    | "title"
    | "titleFamily"
    | "seniority"
    | "matchCategory"
    | "matchReasons"
    | "locations"
    | "remoteStatus"
    | "compensationMin"
    | "compensationMax"
    | "compensationCurrency"
    | "compensationInterval"
    | "compensationText"
    | "descriptionHtml"
    | "descriptionText"
    | "minimumRequirements"
    | "preferredQualifications"
    | "qualificationConfidence"
    | "contentHash"
    | "sourcePostedAt"
    | "sourceUpdatedAt"
    | "lastSeenAt"
    | "inactiveAt"
    | "active"
    | "updatedAt"
  >
>;
export type NewJobVersion = typeof jobVersions.$inferInsert;
export type NewJobEvent = typeof jobEvents.$inferInsert;

export async function lockSourceForJobIngestion(
  tx: JobTransaction,
  sourceId: string,
): Promise<void> {
  const [source] = await tx
    .select({ id: sources.id })
    .from(sources)
    .where(eq(sources.id, sourceId))
    .limit(1)
    .for("update");
  if (!source) throw new Error(`source not found for ingestion: ${sourceId}`);
}

export async function findJobByIdentity(
  tx: JobTransaction,
  input: { sourceId: string; sourceJobId: string | null; canonicalUrl: string },
): Promise<Job | null> {
  const identity = input.sourceJobId
    ? and(eq(jobs.sourceId, input.sourceId), eq(jobs.sourceJobId, input.sourceJobId))
    : and(eq(jobs.sourceId, input.sourceId), eq(jobs.canonicalUrl, input.canonicalUrl));
  const [job] = await tx.select().from(jobs).where(identity).limit(1);
  return job ?? null;
}

export async function findFallbackJobByCanonicalUrl(
  tx: JobTransaction,
  input: { sourceId: string; canonicalUrl: string },
): Promise<Job | null> {
  const [job] = await tx
    .select()
    .from(jobs)
    .where(
      and(
        eq(jobs.sourceId, input.sourceId),
        eq(jobs.canonicalUrl, input.canonicalUrl),
        sql`${jobs.sourceJobId} is null`,
      ),
    )
    .limit(1);
  return job ?? null;
}

export async function promoteFallbackJob(
  tx: JobTransaction,
  input: { jobId: string; sourceJobId: string },
): Promise<Job> {
  const [promoted] = await tx
    .update(jobs)
    .set({ sourceJobId: input.sourceJobId })
    .where(and(eq(jobs.id, input.jobId), sql`${jobs.sourceJobId} is null`))
    .returning();
  if (!promoted) throw new Error(`fallback job cannot be promoted: ${input.jobId}`);
  return promoted;
}

export async function insertJob(tx: JobTransaction, input: NewJob): Promise<Job> {
  const [created] = await tx.insert(jobs).values(input).onConflictDoNothing().returning();
  if (created) return created;

  const existing = await findJobByIdentity(tx, input);
  if (existing) return existing;
  throw new Error(`job identity conflict could not be reloaded: ${input.sourceId}`);
}

export async function updateObservedJob(
  tx: JobTransaction,
  jobId: string,
  patch: ObservedJobPatch,
): Promise<Job> {
  const { lastSeenAt, updatedAt, ...contentPatch } = patch;
  const [updated] = await tx
    .update(jobs)
    .set({
      ...contentPatch,
      ...(lastSeenAt
        ? {
            lastSeenAt: sql`greatest(${jobs.lastSeenAt}, ${lastSeenAt.toISOString()}::timestamptz)`,
          }
        : {}),
      ...(updatedAt
        ? {
            updatedAt: sql`greatest(${jobs.updatedAt}, ${updatedAt.toISOString()}::timestamptz)`,
          }
        : {}),
    })
    .where(eq(jobs.id, jobId))
    .returning();
  if (!updated) throw new Error(`job not found: ${jobId}`);
  return updated;
}

export async function insertJobVersion(
  tx: JobTransaction,
  input: NewJobVersion,
): Promise<{ created: boolean }> {
  const [created] = await tx
    .insert(jobVersions)
    .values(input)
    .onConflictDoNothing({ target: [jobVersions.jobId, jobVersions.contentHash] })
    .returning({ id: jobVersions.id });
  return { created: Boolean(created) };
}

export async function insertJobEvent(
  tx: JobTransaction,
  input: NewJobEvent,
): Promise<{ created: boolean }> {
  const [created] = await tx
    .insert(jobEvents)
    .values(input)
    .onConflictDoNothing({
      target: [jobEvents.scanRunId, jobEvents.jobId, jobEvents.eventType],
    })
    .returning({ id: jobEvents.id });
  return { created: Boolean(created) };
}

export async function listActiveUnobservedJobs(
  tx: JobTransaction,
  input: { sourceId: string; observedJobIds: string[]; observedAt: Date },
): Promise<Job[]> {
  const conditions = [
    eq(jobs.sourceId, input.sourceId),
    eq(jobs.active, true),
    lte(jobs.lastSeenAt, input.observedAt),
  ];
  if (input.observedJobIds.length > 0) {
    conditions.push(notInArray(jobs.id, input.observedJobIds));
  }
  return tx
    .select()
    .from(jobs)
    .where(and(...conditions))
    .for("update");
}

export async function markJobInactive(
  tx: JobTransaction,
  input: { jobId: string; at: Date },
): Promise<void> {
  const [updated] = await tx
    .update(jobs)
    .set({ active: false, inactiveAt: input.at, updatedAt: input.at })
    .where(and(eq(jobs.id, input.jobId), eq(jobs.active, true)))
    .returning({ id: jobs.id });
  if (!updated) throw new Error(`active job not found: ${input.jobId}`);
}
