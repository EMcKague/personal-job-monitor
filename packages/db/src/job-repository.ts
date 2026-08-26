import type { ExtractTablesWithRelations } from "drizzle-orm";
import { and, eq, notInArray } from "drizzle-orm";
import type { PostgresJsTransaction } from "drizzle-orm/postgres-js";
import * as schema from "./schema";
import { jobEvents, jobs, jobVersions, type Job } from "./schema";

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

export async function insertJob(tx: JobTransaction, input: NewJob): Promise<Job> {
  const [created] = await tx.insert(jobs).values(input).onConflictDoNothing().returning();
  if (created) return created;

  const existing = await findJobByIdentity(tx, input);
  if (existing) return existing;

  const [urlCollision] = await tx
    .select()
    .from(jobs)
    .where(and(eq(jobs.sourceId, input.sourceId), eq(jobs.canonicalUrl, input.canonicalUrl)))
    .limit(1);
  if (!urlCollision) {
    throw new Error(`job identity conflict could not be reloaded: ${input.sourceId}`);
  }
  return urlCollision;
}

export async function updateObservedJob(
  tx: JobTransaction,
  jobId: string,
  patch: ObservedJobPatch,
): Promise<Job> {
  const [updated] = await tx.update(jobs).set(patch).where(eq(jobs.id, jobId)).returning();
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
  input: { sourceId: string; observedJobIds: string[] },
): Promise<Job[]> {
  const conditions = [eq(jobs.sourceId, input.sourceId), eq(jobs.active, true)];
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
