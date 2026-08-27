import { scheduleKey } from "@job-monitor/core";
import type {
  DailyDigestEmailProps,
  SourceHealthTotals,
  UnhealthySource,
} from "@job-monitor/email";
import { enqueueOutbox, type Database, type SourceStatus } from "@job-monitor/db";
import { loadEmailJobs } from "./email-job-view";

export type DigestWindow = { from: Date; to: Date; denverLocalDate: string };

const sourceStatuses: SourceStatus[] = [
  "healthy",
  "warning",
  "failing",
  "unsupported",
  "policy_blocked",
  "cost_blocked",
  "paused",
];

function appUrl(): string {
  const value = process.env.APP_URL;
  if (!value) throw new Error("APP_URL is required to build a digest");
  return value.replace(/\/$/, "");
}

function denverLocalDate(now: Date): string {
  return scheduleKey("daily-digest", now).slice("daily-digest:".length);
}

function diagnosticMessages(diagnostics: unknown[]): string[] {
  return diagnostics.slice(0, 3).flatMap((diagnostic) => {
    if (
      diagnostic !== null &&
      typeof diagnostic === "object" &&
      "message" in diagnostic &&
      typeof diagnostic.message === "string"
    ) {
      return [diagnostic.message.slice(0, 240)];
    }
    if (typeof diagnostic === "string") return [diagnostic.slice(0, 240)];
    return [];
  });
}

function deliveredDigestCutoff(payload: Record<string, unknown>, now: Date): Date | null {
  const window = payload.window;
  if (window === null || typeof window !== "object" || Array.isArray(window) || !("to" in window)) {
    return null;
  }
  const value = window.to;
  if (typeof value !== "string") return null;
  const cutoff = new Date(value);
  if (Number.isNaN(cutoff.getTime()) || cutoff.toISOString() !== value) return null;
  return cutoff.getTime() <= now.getTime() ? cutoff : null;
}

async function digestWindow(db: Database, now: Date): Promise<DigestWindow> {
  const delivered = await db.query.notifications.findMany({
    columns: { outboxId: true },
    where: (table, { and, eq }) => and(eq(table.type, "digest"), eq(table.status, "delivered")),
  });
  const outboxIds = [...new Set(delivered.map(({ outboxId }) => outboxId))];
  const deliveredOutboxes =
    outboxIds.length === 0
      ? []
      : await db.query.notificationOutbox.findMany({
          columns: { payload: true },
          where: (table, { and, eq, inArray }) =>
            and(
              inArray(table.id, outboxIds),
              eq(table.type, "digest"),
              eq(table.status, "delivered"),
            ),
        });
  const previousCutoff = deliveredOutboxes
    .flatMap(({ payload }) => deliveredDigestCutoff(payload, now) ?? [])
    .sort((left, right) => right.getTime() - left.getTime())[0];
  return {
    from: previousCutoff ?? new Date(now.getTime() - 86_400_000),
    to: now,
    denverLocalDate: denverLocalDate(now),
  };
}

async function sourceHealthPayload(
  db: Database,
  dashboardBaseUrl: string,
): Promise<Pick<DailyDigestEmailProps, "sourceHealth" | "unhealthySources">> {
  const sourceRows = await db.query.sources.findMany({
    where: (table, { and, eq, isNull }) => and(eq(table.active, true), isNull(table.archivedAt)),
    orderBy: (table, { asc }) => [asc(table.id)],
  });
  const companyIds = [...new Set(sourceRows.map(({ companyId }) => companyId))];
  const companyRows =
    companyIds.length === 0
      ? []
      : await db.query.companies.findMany({
          where: (table, { inArray }) => inArray(table.id, companyIds),
        });
  const companyById = new Map(companyRows.map((company) => [company.id, company.name]));
  const unhealthyIds = sourceRows.filter(({ status }) => status !== "healthy").map(({ id }) => id);
  const recentScans =
    unhealthyIds.length === 0
      ? []
      : await db.query.sourceScans.findMany({
          where: (table, { inArray }) => inArray(table.sourceId, unhealthyIds),
          orderBy: (table, { desc }) => [desc(table.finishedAt), desc(table.id)],
        });
  const latestDiagnostics = new Map<string, unknown[]>();
  for (const scan of recentScans) {
    if (!latestDiagnostics.has(scan.sourceId))
      latestDiagnostics.set(scan.sourceId, scan.diagnostics);
  }

  const sourceHealth = Object.fromEntries(
    sourceStatuses.map((status) => [status, 0]),
  ) as SourceHealthTotals;
  const unhealthySources: UnhealthySource[] = [];
  for (const source of sourceRows) {
    sourceHealth[source.status] += 1;
    if (source.status === "healthy") continue;
    unhealthySources.push({
      company: companyById.get(source.companyId) ?? "Unknown company",
      source: source.name,
      status: source.status,
      diagnostics: diagnosticMessages(
        latestDiagnostics.get(source.id) ?? source.classificationDiagnostics,
      ),
      dashboardUrl: `${dashboardBaseUrl}/sources/${source.id}`,
    });
  }
  return { sourceHealth, unhealthySources };
}

export async function buildAndQueueDigest(
  db: Database,
  input: { now: Date },
): Promise<{ outboxId: string }> {
  const dashboardBaseUrl = appUrl();
  const window = await digestWindow(db, input.now);
  const events = await db.query.jobEvents.findMany({
    where: (table, { and, gt, inArray, lte }) =>
      and(
        inArray(table.eventType, ["discovered", "inactivated"]),
        gt(table.createdAt, window.from),
        lte(table.createdAt, window.to),
      ),
    orderBy: (table, { asc }) => [asc(table.createdAt), asc(table.id)],
  });
  const applyNowIds = events
    .filter(
      ({ eventType, matchCategory }) => eventType === "discovered" && matchCategory === "apply_now",
    )
    .map(({ jobId }) => jobId);
  const goalIds = events
    .filter(
      ({ eventType, matchCategory }) => eventType === "discovered" && matchCategory === "goal",
    )
    .map(({ jobId }) => jobId);
  const inactivatedIds = events
    .filter(({ eventType }) => eventType === "inactivated")
    .map(({ jobId }) => jobId);
  const [applyNowJobs, goalJobs, inactivatedJobs, health] = await Promise.all([
    loadEmailJobs(db, applyNowIds, dashboardBaseUrl),
    loadEmailJobs(db, goalIds, dashboardBaseUrl),
    loadEmailJobs(db, inactivatedIds, dashboardBaseUrl),
    sourceHealthPayload(db, dashboardBaseUrl),
  ]);
  const payload: DailyDigestEmailProps = {
    generatedAt: input.now.toISOString(),
    window: {
      from: window.from.toISOString(),
      to: window.to.toISOString(),
      denverLocalDate: window.denverLocalDate,
    },
    applyNowJobs,
    goalJobs,
    inactivatedJobs,
    ...health,
    dashboardUrl: dashboardBaseUrl,
  };
  const queued = await enqueueOutbox(db, {
    type: "digest",
    idempotencyKey: `digest:${window.denverLocalDate}`,
    payload,
    now: input.now,
    nextAttemptAt: input.now,
  });
  return { outboxId: queued.id };
}
