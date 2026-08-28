import { z } from "zod";
import { BROWSER_SOURCE_BUDGET_MS } from "./scan-budgets";

export const CompanyKindSchema = z.enum(["standard", "goal"]);
export type CompanyKind = z.infer<typeof CompanyKindSchema>;

export const QualificationConfidenceSchema = z.enum(["high", "medium", "low"]);
export type QualificationConfidence = z.infer<typeof QualificationConfidenceSchema>;

export const DiagnosticSchema = z.object({
  category: z.enum([
    "network_timeout",
    "rate_limited",
    "http_error",
    "markup_changed",
    "zero_result_anomaly",
    "pagination_incomplete",
    "browser_blocked",
    "captcha_detected",
    "policy_disallowed",
    "time_budget_exceeded",
    "payload_invalid",
    "ingestion_unauthorized",
    "qualification_parse_warning",
    "email_delivery_failed",
    "unexpected_error",
  ]),
  message: z.string().min(1).max(2_000),
  retryable: z.boolean(),
});

export const LocationSchema = z.object({
  label: z.string().min(1),
  city: z.string().nullable(),
  region: z.string().nullable(),
  country: z.string().nullable(),
});

export const CompensationSchema = z
  .object({
    minimum: z.number().nonnegative().nullable(),
    maximum: z.number().nonnegative().nullable(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .nullable(),
    interval: z.enum(["hour", "day", "week", "month", "year"]).nullable(),
  })
  .refine(({ minimum, maximum }) => minimum === null || maximum === null || minimum <= maximum, {
    message: "compensation minimum must not exceed maximum",
  });

export const ScrapedJobSchema = z.object({
  sourceJobId: z.string().min(1).nullable(),
  canonicalUrl: z.url().refine((value) => new URL(value).protocol === "https:"),
  title: z.string().trim().min(1).max(500),
  locations: z.array(LocationSchema),
  remoteStatus: z.enum(["remote", "hybrid", "onsite", "unknown"]),
  compensation: CompensationSchema.nullable(),
  compensationText: z.string().nullable(),
  descriptionHtml: z.string(),
  descriptionText: z.string(),
  sourcePostedAt: z.iso.datetime().nullable(),
  sourceUpdatedAt: z.iso.datetime().nullable(),
  sourceValidThrough: z.iso.datetime().nullable(),
});

export const SourceConfigSchema = z.object({
  id: z.uuid(),
  name: z.string().min(1),
  url: z.url().refine((value) => new URL(value).protocol === "https:"),
  adapterType: z.string().min(1),
  adapterConfig: z.record(z.string(), z.unknown()),
});

export const ScrapeResultSchema = z.object({
  sourceId: z.uuid(),
  adapterVersion: z.string().min(1),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime(),
  complete: z.boolean(),
  emptyResultConfirmed: z.boolean(),
  jobs: z.array(ScrapedJobSchema),
  diagnostics: z.array(DiagnosticSchema),
});

export function isTrustedScrapeResult(result: {
  complete: boolean;
  emptyResultConfirmed: boolean;
  jobs: readonly unknown[];
  diagnostics: readonly { category: string }[];
}): boolean {
  return (
    result.complete &&
    (result.jobs.length > 0 || result.emptyResultConfirmed) &&
    result.diagnostics.every(({ category }) => category === "qualification_parse_warning")
  );
}

export const SourceAssignmentSchema = SourceConfigSchema.extend({
  leaseOwner: z.string().min(1),
  budgetMs: z.number().int().positive().max(BROWSER_SOURCE_BUDGET_MS),
});

export const BrowserAssignmentsSchema = z.object({
  scanRunId: z.uuid(),
  sources: z.array(SourceAssignmentSchema),
});

export const BrowserSourcesRequestSchema = z
  .object({
    trigger: z.enum(["schedule", "manual"]),
    requestedSourceId: z.uuid().optional(),
  })
  .strict();

export const BrowserIngestRequestSchema = z.object({
  scanRunId: z.uuid(),
  sourceId: z.uuid(),
  result: ScrapeResultSchema,
});

export const IngestSummarySchema = z.object({
  discovered: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative(),
  inactivated: z.number().int().nonnegative(),
  reactivated: z.number().int().nonnegative(),
  newApplyNowJobIds: z.array(z.uuid()),
  newGoalJobIds: z.array(z.uuid()),
});

export const BrowserIngestResponseSchema = z.object({
  accepted: z.boolean(),
  summary: IngestSummarySchema,
});

export const WorkerSummarySchema = z.object({
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
});

export const BrowserCompleteRequestSchema = z.object({
  scanRunId: z.uuid(),
  finishedAt: z.iso.datetime(),
  workerSummary: WorkerSummarySchema,
});

export const BrowserCompleteResponseSchema = z.object({
  finalized: z.boolean(),
  notificationQueued: z.boolean(),
});

export type ScrapedJob = z.infer<typeof ScrapedJobSchema>;
export type Compensation = z.infer<typeof CompensationSchema>;
export type ScrapeResult = z.infer<typeof ScrapeResultSchema>;
export type Diagnostic = z.infer<typeof DiagnosticSchema>;
export type SourceConfig = z.infer<typeof SourceConfigSchema>;
export type SourceAssignment = z.infer<typeof SourceAssignmentSchema>;
export type BrowserAssignments = z.infer<typeof BrowserAssignmentsSchema>;
export type BrowserSourcesRequest = z.infer<typeof BrowserSourcesRequestSchema>;
export type BrowserIngestRequest = z.infer<typeof BrowserIngestRequestSchema>;
export type BrowserIngestResponse = z.infer<typeof BrowserIngestResponseSchema>;
export type BrowserCompleteRequest = z.infer<typeof BrowserCompleteRequestSchema>;
export type BrowserCompleteResponse = z.infer<typeof BrowserCompleteResponseSchema>;
export type IngestSummary = z.infer<typeof IngestSummarySchema>;
export type WorkerSummary = z.infer<typeof WorkerSummarySchema>;
