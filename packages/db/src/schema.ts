import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export const companyKind = pgEnum("company_kind", ["standard", "goal"]);
export const sourceRuntime = pgEnum("source_runtime", ["vercel", "github_actions"]);
export const sourceStatus = pgEnum("source_status", [
  "healthy",
  "warning",
  "failing",
  "unsupported",
  "policy_blocked",
  "cost_blocked",
  "paused",
]);
export const remoteStatus = pgEnum("remote_status", ["remote", "hybrid", "onsite", "unknown"]);
export const qualificationConfidence = pgEnum("qualification_conf", ["high", "medium", "low"]);
export const scanTrigger = pgEnum("scan_trigger", [
  "schedule",
  "manual",
  "stale_finalizer",
  "live_smoke",
]);
export const scanStatus = pgEnum("scan_status", ["running", "complete", "partial", "failed"]);
export const jobEventType = pgEnum("job_event_type", [
  "discovered",
  "updated",
  "inactivated",
  "reactivated",
]);
export const matchCategory = pgEnum("match_category", ["apply_now", "goal", "excluded"]);
export const notificationType = pgEnum("notification_type", ["immediate", "digest"]);
export const deliveryStatus = pgEnum("delivery_status", [
  "pending",
  "sending",
  "delivered",
  "failed",
]);

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
};

export function canonicalSourceUrlSql(column: SQLWrapper): SQL {
  const withoutFragment = sql`regexp_replace(btrim(${column}), '#.*$', '')`;
  const authority = sql`lower(regexp_replace(${withoutFragment}, '^([^:]+://[^/?#]+).*$', '\\1'))`;
  const normalizedAuthority = sql`regexp_replace(regexp_replace(${authority}, '^https://(.+):0*443$', 'https://\\1'), '^http://(.+):0*80$', 'http://\\1')`;
  const tail = sql`regexp_replace(${withoutFragment}, '^[^:]+://[^/?#]+', '')`;
  const path = sql`regexp_replace(split_part(${tail}, '?', 1), '/+$', '')`;
  const query = sql`case when strpos(${tail}, '?') = 0 or ${tail} ~ '\\?$' then '' else substring(${tail} from strpos(${tail}, '?')) end`;
  return sql`(${normalizedAuthority} || ${path} || ${query})`;
}

export function normalizeSourceUrl(input: string): string {
  const url = new URL(input.trim());
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("canonical source URL requires HTTPS without credentials");
  }
  url.hash = "";
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.protocol}//${url.host}${path}${url.search}`;
}

export const companies = pgTable(
  "companies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    kind: companyKind("kind").notNull(),
    notes: text("notes"),
    ...timestamps,
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("companies_active_normalized_name_uidx")
      .on(sql`lower(regexp_replace(btrim(${table.name}), '\\s+', ' ', 'g'))`)
      .where(sql`${table.archivedAt} is null`),
  ],
);

export const sources = pgTable(
  "sources",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id),
    name: text("name").notNull(),
    url: text("url").notNull(),
    detectedAdapterType: text("detected_adapter_type").notNull(),
    detectedRuntime: sourceRuntime("detected_runtime").notNull(),
    adapterType: text("adapter_type").notNull(),
    adapterConfig: jsonb("adapter_config").$type<Record<string, unknown>>().notNull().default({}),
    adapterVersion: text("adapter_version"),
    runtime: sourceRuntime("runtime").notNull(),
    classificationDiagnostics: jsonb("classification_diagnostics")
      .$type<unknown[]>()
      .notNull()
      .default([]),
    adapterOverrideType: text("adapter_override_type"),
    runtimeOverride: sourceRuntime("runtime_override"),
    status: sourceStatus("status").notNull().default("healthy"),
    active: boolean("active").notNull().default(true),
    lastAttemptedAt: timestamp("last_attempted_at", { withTimezone: true }),
    lastSucceededAt: timestamp("last_succeeded_at", { withTimezone: true }),
    lastMatchAt: timestamp("last_match_at", { withTimezone: true }),
    lastJobCount: integer("last_job_count"),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    consecutiveBudgetFailures: integer("consecutive_budget_failures").notNull().default(0),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    ...timestamps,
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("sources_active_normalized_url_uidx")
      .on(table.url)
      .where(sql`${table.archivedAt} is null`),
    index("sources_lease_eligibility_idx").on(
      table.runtime,
      table.status,
      table.active,
      table.leaseExpiresAt,
    ),
    index("sources_company_id_idx").on(table.companyId),
    check(
      "sources_last_job_count_nonnegative",
      sql`${table.lastJobCount} is null or ${table.lastJobCount} >= 0`,
    ),
    check("sources_consecutive_failures_nonnegative", sql`${table.consecutiveFailures} >= 0`),
    check(
      "sources_consecutive_budget_failures_nonnegative",
      sql`${table.consecutiveBudgetFailures} >= 0`,
    ),
    check(
      "sources_url_canonical",
      sql`${table.url} = ${canonicalSourceUrlSql(table.url)} and ${table.url} ~ '^https://(\\[[0-9a-f:.]+\\]|[a-z0-9.-]+)(:0|:[1-9][0-9]*)?(/[^?#]*)?(\\?[^#]+)?$' and strpos(split_part(regexp_replace(${table.url}, '^[^:]+://[^/?#]+', ''), '?', 1), chr(92)) = 0 and lower(split_part(regexp_replace(${table.url}, '^[^:]+://[^/?#]+', ''), '?', 1)) !~ '(^|/)(\\.|%2e){1,2}(/|$)'`,
    ),
  ],
);

export const scanRuns = pgTable(
  "scan_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    runtime: sourceRuntime("runtime").notNull(),
    trigger: scanTrigger("trigger").notNull(),
    slot: text("slot"),
    localDate: date("local_date"),
    status: scanStatus("status").notNull().default("running"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    expectedSources: integer("expected_sources").notNull().default(0),
    completedSources: integer("completed_sources").notNull().default(0),
    summary: jsonb("summary").$type<Record<string, unknown>>().notNull().default({}),
  },
  (table) => [
    check("scan_runs_expected_sources_nonnegative", sql`${table.expectedSources} >= 0`),
    check("scan_runs_completed_sources_nonnegative", sql`${table.completedSources} >= 0`),
  ],
);

export const sourceScans = pgTable(
  "source_scans",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    scanRunId: uuid("scan_run_id")
      .notNull()
      .references(() => scanRuns.id),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id),
    adapterType: text("adapter_type").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }).notNull(),
    durationMs: integer("duration_ms").notNull(),
    observedCount: integer("observed_count").notNull(),
    complete: boolean("complete").notNull(),
    status: sourceStatus("status").notNull(),
    diagnostics: jsonb("diagnostics").$type<unknown[]>().notNull().default([]),
  },
  (table) => [
    uniqueIndex("source_scans_run_source_uidx").on(table.scanRunId, table.sourceId),
    index("source_scans_source_id_idx").on(table.sourceId),
    check("source_scans_duration_nonnegative", sql`${table.durationMs} >= 0`),
    check("source_scans_observed_count_nonnegative", sql`${table.observedCount} >= 0`),
  ],
);

export const jobs = pgTable(
  "jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id),
    sourceJobId: text("source_job_id"),
    canonicalUrl: text("canonical_url").notNull(),
    title: text("title").notNull(),
    titleFamily: text("title_family"),
    seniority: text("seniority"),
    matchCategory: matchCategory("match_category").notNull(),
    matchReasons: jsonb("match_reasons").$type<unknown[]>().notNull().default([]),
    locations: jsonb("locations").$type<unknown[]>().notNull().default([]),
    remoteStatus: remoteStatus("remote_status").notNull().default("unknown"),
    compensationMin: numeric("compensation_min", { precision: 14, scale: 2, mode: "number" }),
    compensationMax: numeric("compensation_max", { precision: 14, scale: 2, mode: "number" }),
    compensationCurrency: text("compensation_currency"),
    compensationInterval: text("compensation_interval"),
    compensationText: text("compensation_text"),
    descriptionHtml: text("description_html").notNull().default(""),
    descriptionText: text("description_text").notNull().default(""),
    minimumRequirements: jsonb("minimum_requirements").$type<unknown[]>().notNull().default([]),
    preferredQualifications: jsonb("preferred_qualifications")
      .$type<unknown[]>()
      .notNull()
      .default([]),
    qualificationConfidence: qualificationConfidence("qualification_confidence"),
    contentHash: text("content_hash").notNull(),
    sourcePostedAt: timestamp("source_posted_at", { withTimezone: true }),
    sourceUpdatedAt: timestamp("source_updated_at", { withTimezone: true }),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    inactiveAt: timestamp("inactive_at", { withTimezone: true }),
    active: boolean("active").notNull().default(true),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("jobs_source_source_job_id_uidx")
      .on(table.sourceId, table.sourceJobId)
      .where(sql`${table.sourceJobId} is not null`),
    uniqueIndex("jobs_source_canonical_url_uidx")
      .on(table.sourceId, table.canonicalUrl)
      .where(sql`${table.canonicalUrl} is not null`),
    index("jobs_company_active_idx").on(table.companyId, table.active),
    check(
      "jobs_compensation_min_nonnegative",
      sql`${table.compensationMin} is null or ${table.compensationMin} >= 0`,
    ),
    check(
      "jobs_compensation_max_nonnegative",
      sql`${table.compensationMax} is null or ${table.compensationMax} >= 0`,
    ),
    check(
      "jobs_compensation_range_valid",
      sql`${table.compensationMin} is null or ${table.compensationMax} is null or ${table.compensationMin} <= ${table.compensationMax}`,
    ),
  ],
);

export const jobVersions = pgTable(
  "job_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id),
    sourceScanId: uuid("source_scan_id")
      .notNull()
      .references(() => sourceScans.id),
    contentHash: text("content_hash").notNull(),
    locations: jsonb("locations").$type<unknown[]>().notNull().default([]),
    compensationMin: numeric("compensation_min", { precision: 14, scale: 2, mode: "number" }),
    compensationMax: numeric("compensation_max", { precision: 14, scale: 2, mode: "number" }),
    compensationCurrency: text("compensation_currency"),
    compensationInterval: text("compensation_interval"),
    compensationText: text("compensation_text"),
    descriptionHtml: text("description_html").notNull().default(""),
    descriptionText: text("description_text").notNull().default(""),
    minimumRequirements: jsonb("minimum_requirements").$type<unknown[]>().notNull().default([]),
    preferredQualifications: jsonb("preferred_qualifications")
      .$type<unknown[]>()
      .notNull()
      .default([]),
    qualificationConfidence: qualificationConfidence("qualification_confidence"),
    sourcePostedAt: timestamp("source_posted_at", { withTimezone: true }),
    sourceUpdatedAt: timestamp("source_updated_at", { withTimezone: true }),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex("job_versions_job_content_hash_uidx").on(table.jobId, table.contentHash),
    index("job_versions_source_scan_id_idx").on(table.sourceScanId),
    check(
      "job_versions_compensation_min_nonnegative",
      sql`${table.compensationMin} is null or ${table.compensationMin} >= 0`,
    ),
    check(
      "job_versions_compensation_max_nonnegative",
      sql`${table.compensationMax} is null or ${table.compensationMax} >= 0`,
    ),
    check(
      "job_versions_compensation_range_valid",
      sql`${table.compensationMin} is null or ${table.compensationMax} is null or ${table.compensationMin} <= ${table.compensationMax}`,
    ),
  ],
);

export const jobEvents = pgTable(
  "job_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    scanRunId: uuid("scan_run_id")
      .notNull()
      .references(() => scanRuns.id),
    sourceScanId: uuid("source_scan_id")
      .notNull()
      .references(() => sourceScans.id),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id),
    eventType: jobEventType("event_type").notNull(),
    matchCategory: matchCategory("match_category").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("job_events_run_job_type_uidx").on(table.scanRunId, table.jobId, table.eventType),
    index("job_events_source_scan_id_idx").on(table.sourceScanId),
  ],
);

export const notificationOutbox = pgTable(
  "notification_outbox",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    type: notificationType("type").notNull(),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: deliveryStatus("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    claimToken: uuid("claim_token"),
    lastError: text("last_error"),
    ...timestamps,
  },
  (table) => [
    index("notification_outbox_claim_idx").on(table.status, table.nextAttemptAt, table.lockedUntil),
    check("notification_outbox_attempts_nonnegative", sql`${table.attempts} >= 0`),
    check(
      "notification_outbox_claim_state",
      sql`(${table.status} = 'sending' and ${table.claimToken} is not null and ${table.lockedUntil} is not null) or (${table.status} <> 'sending' and ${table.claimToken} is null)`,
    ),
  ],
);

export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    outboxId: uuid("outbox_id")
      .notNull()
      .references(() => notificationOutbox.id),
    scanRunId: uuid("scan_run_id").references(() => scanRuns.id),
    jobIds: jsonb("job_ids").$type<string[]>().notNull().default([]),
    type: notificationType("type").notNull(),
    recipient: text("recipient").notNull(),
    status: deliveryStatus("status").notNull().default("pending"),
    resendMessageId: text("resend_message_id"),
    errorMessage: text("error_message"),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("notifications_outbox_id_uidx").on(table.outboxId)],
);

export type Company = typeof companies.$inferSelect;
export type Source = typeof sources.$inferSelect;
export type ScanRun = typeof scanRuns.$inferSelect;
export type SourceScan = typeof sourceScans.$inferSelect;
export type Job = typeof jobs.$inferSelect;
export type JobVersion = typeof jobVersions.$inferSelect;
export type JobEvent = typeof jobEvents.$inferSelect;
export type OutboxRecord = typeof notificationOutbox.$inferSelect;
export type Notification = typeof notifications.$inferSelect;

export type CompanyKind = (typeof companyKind.enumValues)[number];
export type SourceRuntime = (typeof sourceRuntime.enumValues)[number];
export type SourceStatus = (typeof sourceStatus.enumValues)[number];
export type ScanTrigger = (typeof scanTrigger.enumValues)[number];
export type ScanStatus = (typeof scanStatus.enumValues)[number];
export type NotificationType = (typeof notificationType.enumValues)[number];
export type DeliveryStatus = (typeof deliveryStatus.enumValues)[number];
