import { DiagnosticSchema, LocationSchema, sanitizeDescriptionHtml } from "@job-monitor/core";
import type {
  CompanyKind,
  Database,
  DeliveryStatus,
  ScanStatus,
  ScanTrigger,
  SourceRuntime,
  SourceStatus,
} from "@job-monitor/db";
import { z } from "zod";

const PAGE_SIZE = 50;
const PAGE_FETCH_SIZE = PAGE_SIZE + 1;
const COMPANY_OPTION_LIMIT = 250;
const VERSION_LIMIT = 100;
const EVENT_LIMIT = 250;
const SOURCE_OUTCOME_LIMIT = 250;
const DIAGNOSTIC_RAW_LIMIT = 256;
const DIAGNOSTIC_DISPLAY_LIMIT = 100;
const MAX_DIAGNOSTIC_MESSAGE_BYTES = 8_000;
const MAX_QUERY_LENGTH = 120;
const MAX_CURSOR_LENGTH = 512;
const MAX_TEXT_LENGTH = 500;
const MAX_DESCRIPTION_HTML_LENGTH = 100_000;
const MAX_DESCRIPTION_TEXT_LENGTH = 50_000;

export const DASHBOARD_TITLE_FAMILIES = [
  "software-development-engineer",
  "software-engineer",
  "software-developer",
  "web-engineer",
  "web-developer",
  "frontend-engineer",
  "frontend-developer",
  "backend-engineer",
  "backend-developer",
  "fullstack-engineer",
  "fullstack-developer",
  "application-engineer",
  "application-developer",
] as const;

export const DASHBOARD_SENIORITIES = [
  "junior",
  "mid",
  "senior",
  "staff",
  "principal",
  "lead",
  "unknown",
] as const;

type DashboardTitleFamily = (typeof DASHBOARD_TITLE_FAMILIES)[number];
type DashboardSeniority = (typeof DASHBOARD_SENIORITIES)[number];
type CursorKind = "jobs" | "scans" | "notifications";

export type JobFilters = {
  query?: string;
  companyId?: string;
  companyKind?: "standard" | "goal";
  active?: boolean;
  titleFamily?: string;
  seniority?: string;
  firstSeenFrom?: Date;
  firstSeenTo?: Date;
  cursor?: string;
};

export type JobFilterValues = {
  query: string;
  companyId: string;
  companyKind: "" | "standard" | "goal";
  active: "" | "true" | "false";
  titleFamily: string;
  seniority: string;
  from: string;
  to: string;
};

export const EMPTY_JOB_FILTER_VALUES: JobFilterValues = {
  query: "",
  companyId: "",
  companyKind: "",
  active: "",
  titleFamily: "",
  seniority: "",
  from: "",
  to: "",
};

export type CompanyOptionView = { id: string; name: string };
export type DiagnosticView = { category: string; message: string };

export type DashboardJobView = {
  id: string;
  companyId: string;
  companyName: string;
  companyKind: CompanyKind;
  sourceId: string;
  sourceName: string;
  title: string;
  titleFamily: string | null;
  seniority: DashboardSeniority;
  matchCategory: "apply_now" | "goal" | "excluded";
  matchReasons: string[];
  locations: string[];
  remoteStatus: "remote" | "hybrid" | "onsite" | "unknown";
  applicationUrl: string | null;
  active: boolean;
  firstSeenAt: Date;
  lastSeenAt: Date;
  inactiveAt: Date | null;
};

export type JobVersionView = {
  id: string;
  sourceScanId: string;
  scanRunId: string;
  scanStatus: ScanStatus;
  contentHash: string;
  locations: string[];
  compensationMin: number | null;
  compensationMax: number | null;
  compensationCurrency: string | null;
  compensationInterval: string | null;
  compensationText: string | null;
  descriptionHtml: string;
  descriptionText: string;
  minimumRequirements: string[];
  preferredQualifications: string[];
  qualificationConfidence: "high" | "medium" | "low" | null;
  sourcePostedAt: Date | null;
  sourceUpdatedAt: Date | null;
  sourceValidThrough: Date | null;
  observedAt: Date;
};

export type JobEventView = {
  id: string;
  scanRunId: string;
  sourceScanId: string;
  eventType: "discovered" | "updated" | "inactivated" | "reactivated";
  matchCategory: "apply_now" | "goal" | "excluded";
  scanRuntime: SourceRuntime;
  scanTrigger: ScanTrigger;
  scanStatus: ScanStatus;
  createdAt: Date;
};

export type DashboardJobDetailView = DashboardJobView & {
  compensationMin: number | null;
  compensationMax: number | null;
  compensationCurrency: string | null;
  compensationInterval: string | null;
  compensationText: string | null;
  descriptionHtml: string;
  descriptionText: string;
  minimumRequirements: string[];
  preferredQualifications: string[];
  qualificationConfidence: "high" | "medium" | "low" | null;
  sourcePostedAt: Date | null;
  sourceUpdatedAt: Date | null;
  sourceValidThrough: Date | null;
  versions: JobVersionView[];
  versionsTruncated: boolean;
  events: JobEventView[];
  eventsTruncated: boolean;
};

export type PaginatedJobs = { items: DashboardJobView[]; nextCursor: string | null };

export type ScanRunView = {
  id: string;
  runtime: SourceRuntime;
  trigger: ScanTrigger;
  slot: string | null;
  localDate: string | null;
  status: ScanStatus;
  startedAt: Date;
  finishedAt: Date | null;
  durationMs: number | null;
  expectedSources: number;
  completedSources: number;
  sourcesSucceeded: number;
  sourcesFailed: number;
};

export type SourceScanOutcomeView = {
  id: string;
  sourceId: string;
  sourceName: string;
  companyName: string;
  adapterType: string;
  status: SourceStatus;
  complete: boolean;
  startedAt: Date;
  finishedAt: Date;
  durationMs: number;
  observedCount: number;
  diagnostics: DiagnosticView[];
  diagnosticsTruncated: boolean;
};

export type ScanRunDetailView = ScanRunView & {
  outcomes: SourceScanOutcomeView[];
  outcomesTruncated: boolean;
  missingOutcomeCount: number;
};

export type PaginatedScanRuns = { items: ScanRunView[]; nextCursor: string | null };

export type NotificationView = {
  id: string;
  type: "immediate" | "digest";
  status: DeliveryStatus;
  attempts: number;
  nextAttemptAt: Date | null;
  error: string | null;
  recipient: string | null;
  resendMessageId: string | null;
  scanRunId: string | null;
  jobIds: string[];
  createdAt: Date;
  sentAt: Date | null;
};

export type PaginatedNotifications = { items: NotificationView[]; nextCursor: string | null };

export class DashboardValidationError extends Error {
  constructor() {
    super("Invalid dashboard request");
    this.name = "DashboardValidationError";
  }
}

const jobFiltersSchema = z
  .object({
    query: z.string().trim().max(MAX_QUERY_LENGTH).optional(),
    companyId: z.uuid().optional(),
    companyKind: z.enum(["standard", "goal"]).optional(),
    active: z.boolean().optional(),
    titleFamily: z.enum(DASHBOARD_TITLE_FAMILIES).optional(),
    seniority: z.enum(DASHBOARD_SENIORITIES).optional(),
    firstSeenFrom: z.date().optional(),
    firstSeenTo: z.date().optional(),
    cursor: z.string().min(1).max(MAX_CURSOR_LENGTH).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.firstSeenFrom &&
      value.firstSeenTo &&
      value.firstSeenFrom.getTime() > value.firstSeenTo.getTime()
    ) {
      context.addIssue({ code: "custom", message: "invalid date range" });
    }
  });

const exactTimestampSchema = z.string().superRefine((value, context) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z$/.exec(value);
  if (!match) {
    context.addIssue({ code: "custom", message: "invalid exact timestamp" });
    return;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (
    year < 1 ||
    year > 9_999 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > (daysInMonth[month - 1] ?? 0) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    context.addIssue({ code: "custom", message: "invalid exact timestamp" });
  }
});

const cursorSchema = z
  .object({
    v: z.literal(2),
    kind: z.enum(["jobs", "scans", "notifications"]),
    at: exactTimestampSchema,
    id: z.uuid(),
  })
  .strict();

type CursorValue = z.infer<typeof cursorSchema>;

function invalid(): never {
  throw new DashboardValidationError();
}

function boundedText(value: unknown, max = MAX_TEXT_LENGTH): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized ? normalized.slice(0, max) : null;
}

function nullableDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date : null;
}

function requiredDate(value: unknown): Date {
  const date = nullableDate(value);
  if (!date) throw new Error("Invalid persisted dashboard timestamp");
  return date;
}

function nonnegativeInteger(value: unknown): number {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isInteger(number) && number >= 0 ? number : 0;
}

function nullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function boundedStringArray(value: unknown, limit: number, maxLength = MAX_TEXT_LENGTH): string[] {
  if (!Array.isArray(value)) return [];
  const output: string[] = [];
  for (const candidate of value) {
    const text = boundedText(candidate, maxLength);
    if (!text) continue;
    output.push(text);
    if (output.length === limit) break;
  }
  return output;
}

function locationLabels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const output: string[] = [];
  for (const candidate of value) {
    if (typeof candidate === "string") {
      const label = boundedText(candidate, 160);
      if (label) output.push(label);
    } else {
      const parsed = LocationSchema.safeParse(candidate);
      const label = parsed.success ? boundedText(parsed.data.label, 160) : null;
      if (label) output.push(label);
    }
    if (output.length === 20) break;
  }
  return output;
}

function diagnosticViews(
  value: unknown,
  rawDiagnosticsTruncated: boolean,
): { diagnostics: DiagnosticView[]; diagnosticsTruncated: boolean } {
  if (!Array.isArray(value)) {
    return { diagnostics: [], diagnosticsTruncated: rawDiagnosticsTruncated };
  }
  const output: DiagnosticView[] = [];
  let diagnosticsTruncated = rawDiagnosticsTruncated || value.length > DIAGNOSTIC_RAW_LIMIT;
  for (const candidate of value.slice(0, DIAGNOSTIC_RAW_LIMIT)) {
    const parsed = DiagnosticSchema.safeParse(candidate);
    if (!parsed.success) continue;
    if (output.length < DIAGNOSTIC_DISPLAY_LIMIT) {
      output.push({
        category: parsed.data.category,
        message: parsed.data.message.slice(0, MAX_TEXT_LENGTH),
      });
    } else {
      diagnosticsTruncated = true;
    }
  }
  return { diagnostics: output, diagnosticsTruncated };
}

function safeApplicationUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2_048) return null;
  const text = value.trim();
  if (!text) return null;
  try {
    const url = new URL(text);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    const normalized = url.toString();
    return normalized.length <= 2_048 ? normalized : null;
  } catch {
    return null;
  }
}

function qualificationConfidence(value: unknown): "high" | "medium" | "low" | null {
  return value === "high" || value === "medium" || value === "low" ? value : null;
}

function seniority(value: unknown): DashboardSeniority {
  return DASHBOARD_SENIORITIES.includes(value as DashboardSeniority)
    ? (value as DashboardSeniority)
    : "unknown";
}

function exactSortKey(value: unknown): string {
  const parsed = exactTimestampSchema.safeParse(value);
  if (!parsed.success) throw new Error("Invalid persisted dashboard sort key");
  return parsed.data;
}

function encodeCursor(kind: CursorKind, at: unknown, id: string): string {
  return Buffer.from(JSON.stringify({ v: 2, kind, at: exactSortKey(at), id }), "utf8").toString(
    "base64url",
  );
}

function decodeCursor(value: unknown, expectedKind: CursorKind): CursorValue {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > MAX_CURSOR_LENGTH ||
    !/^[A-Za-z0-9_-]+$/.test(value)
  ) {
    return invalid();
  }
  try {
    const buffer = Buffer.from(value, "base64url");
    if (buffer.toString("base64url") !== value) return invalid();
    const decoded = buffer.toString("utf8");
    if (Buffer.byteLength(decoded, "utf8") > MAX_CURSOR_LENGTH) return invalid();
    const parsed = cursorSchema.safeParse(JSON.parse(decoded));
    if (!parsed.success || parsed.data.kind !== expectedKind) return invalid();
    return parsed.data;
  } catch {
    return invalid();
  }
}

function validateJobFilters(input: JobFilters): z.infer<typeof jobFiltersSchema> {
  const parsed = jobFiltersSchema.safeParse(input);
  if (!parsed.success) return invalid();
  const filters = {
    ...parsed.data,
    query: parsed.data.query || undefined,
  };
  if (filters.cursor) decodeCursor(filters.cursor, "jobs");
  return filters;
}

function inputRecord(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return invalid();
  return input as Record<string, unknown>;
}

function inputString(record: Record<string, unknown>, key: string, maxLength: number): string {
  const value = record[key];
  if (value === undefined) return "";
  if (typeof value !== "string" || value.length > maxLength) return invalid();
  return value;
}

const denverPartsFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Denver",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function dateParts(date: Date): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  const parts = new Map(
    denverPartsFormatter
      .formatToParts(date)
      .filter(({ type }) => type !== "literal")
      .map(({ type, value }) => [type, Number(value)]),
  );
  const year = parts.get("year");
  const month = parts.get("month");
  const day = parts.get("day");
  const hour = parts.get("hour");
  const minute = parts.get("minute");
  const second = parts.get("second");
  if ([year, month, day, hour, minute, second].some((value) => value === undefined)) {
    throw new Error("Denver date conversion failed");
  }
  return {
    year: year!,
    month: month!,
    day: day!,
    hour: hour!,
    minute: minute!,
    second: second!,
  };
}

function parseCalendarDate(value: string): { year: number; month: number; day: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return invalid();
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return invalid();
  }
  return { year, month, day };
}

function denverMidnight(value: { year: number; month: number; day: number }): Date {
  const target = Date.UTC(value.year, value.month - 1, value.day);
  let instant = target;
  for (let iteration = 0; iteration < 4; iteration += 1) {
    const parts = dateParts(new Date(instant));
    const represented = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
    );
    const next = target - (represented - instant);
    if (next === instant) break;
    instant = next;
  }
  const result = new Date(instant);
  const parts = dateParts(result);
  if (
    parts.year !== value.year ||
    parts.month !== value.month ||
    parts.day !== value.day ||
    parts.hour !== 0 ||
    parts.minute !== 0 ||
    parts.second !== 0
  ) {
    return invalid();
  }
  return result;
}

function nextCalendarDate(value: { year: number; month: number; day: number }) {
  const next = new Date(Date.UTC(value.year, value.month - 1, value.day + 1));
  return { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() };
}

export function parseJobSearchParams(input: unknown): {
  filters: JobFilters;
  values: JobFilterValues;
} {
  const record = inputRecord(input);
  const allowed = new Set([
    "query",
    "companyId",
    "companyKind",
    "active",
    "titleFamily",
    "seniority",
    "from",
    "to",
    "cursor",
  ]);
  if (Object.keys(record).some((key) => !allowed.has(key))) return invalid();

  const query = inputString(record, "query", MAX_QUERY_LENGTH).trim();
  const companyId = inputString(record, "companyId", 36);
  const companyKind = inputString(record, "companyKind", 8);
  const active = inputString(record, "active", 5);
  const titleFamily = inputString(record, "titleFamily", 40);
  const requestedSeniority = inputString(record, "seniority", 16);
  const from = inputString(record, "from", 10);
  const to = inputString(record, "to", 10);
  const cursorPresent = Object.prototype.hasOwnProperty.call(record, "cursor");
  const cursor = inputString(record, "cursor", MAX_CURSOR_LENGTH);

  if (companyId && !z.uuid().safeParse(companyId).success) return invalid();
  if (companyKind && companyKind !== "standard" && companyKind !== "goal") return invalid();
  if (active && active !== "true" && active !== "false") return invalid();
  if (titleFamily && !DASHBOARD_TITLE_FAMILIES.includes(titleFamily as DashboardTitleFamily)) {
    return invalid();
  }
  if (
    requestedSeniority &&
    !DASHBOARD_SENIORITIES.includes(requestedSeniority as DashboardSeniority)
  ) {
    return invalid();
  }

  const fromParts = from ? parseCalendarDate(from) : null;
  const toParts = to ? parseCalendarDate(to) : null;
  const firstSeenFrom = fromParts ? denverMidnight(fromParts) : undefined;
  const firstSeenTo = toParts ? denverMidnight(nextCalendarDate(toParts)) : undefined;
  if (fromParts && toParts) {
    const fromKey = Date.UTC(fromParts.year, fromParts.month - 1, fromParts.day);
    const toKey = Date.UTC(toParts.year, toParts.month - 1, toParts.day);
    if (fromKey > toKey) return invalid();
  }
  if (cursorPresent) decodeCursor(cursor, "jobs");

  const values: JobFilterValues = {
    query,
    companyId,
    companyKind: companyKind as JobFilterValues["companyKind"],
    active: active as JobFilterValues["active"],
    titleFamily,
    seniority: requestedSeniority,
    from,
    to,
  };
  return {
    values,
    filters: {
      ...(query ? { query } : {}),
      ...(companyId ? { companyId } : {}),
      ...(companyKind ? { companyKind: companyKind as "standard" | "goal" } : {}),
      ...(active ? { active: active === "true" } : {}),
      ...(titleFamily ? { titleFamily } : {}),
      ...(requestedSeniority ? { seniority: requestedSeniority } : {}),
      ...(firstSeenFrom ? { firstSeenFrom } : {}),
      ...(firstSeenTo ? { firstSeenTo } : {}),
      ...(cursorPresent ? { cursor } : {}),
    },
  };
}

export function parseHistorySearchParams(
  kind: "scans" | "notifications",
  input: unknown,
): string | undefined {
  const record = inputRecord(input);
  if (Object.keys(record).some((key) => key !== "cursor")) return invalid();
  const cursorPresent = Object.prototype.hasOwnProperty.call(record, "cursor");
  const cursor = inputString(record, "cursor", MAX_CURSOR_LENGTH);
  if (!cursorPresent) return undefined;
  decodeCursor(cursor, kind);
  return cursor;
}

type JobRow = {
  id: string;
  companyId: string;
  companyName: string;
  companyKind: CompanyKind;
  sourceId: string;
  sourceName: string;
  title: string;
  titleFamily: unknown;
  seniority: unknown;
  matchCategory: "apply_now" | "goal" | "excluded";
  matchReasons: unknown;
  locations: unknown;
  remoteStatus: "remote" | "hybrid" | "onsite" | "unknown";
  canonicalUrl: unknown;
  active: boolean;
  firstSeenAt: Date | string;
  lastSeenAt: Date | string;
  inactiveAt: Date | string | null;
};

type JobListRow = JobRow & { sortKey: unknown };

function mapJob(row: JobRow): DashboardJobView {
  return {
    id: row.id,
    companyId: row.companyId,
    companyName: boundedText(row.companyName, 200) ?? "Unknown company",
    companyKind: row.companyKind,
    sourceId: row.sourceId,
    sourceName: boundedText(row.sourceName, 200) ?? "Unknown source",
    title: boundedText(row.title, 500) ?? "Untitled job",
    titleFamily: boundedText(row.titleFamily, 40),
    seniority: seniority(row.seniority),
    matchCategory: row.matchCategory,
    matchReasons: boundedStringArray(row.matchReasons, 20, 240),
    locations: locationLabels(row.locations),
    remoteStatus: row.remoteStatus,
    applicationUrl: safeApplicationUrl(row.canonicalUrl),
    active: row.active,
    firstSeenAt: requiredDate(row.firstSeenAt),
    lastSeenAt: requiredDate(row.lastSeenAt),
    inactiveAt: nullableDate(row.inactiveAt),
  };
}

export async function listDashboardJobs(db: Database, input: JobFilters): Promise<PaginatedJobs> {
  const filters = validateJobFilters(input);
  const cursor = filters.cursor ? decodeCursor(filters.cursor, "jobs") : null;
  const query = filters.query ?? null;
  const companyId = filters.companyId ?? null;
  const companyKind = filters.companyKind ?? null;
  const active = filters.active ?? null;
  const titleFamily = filters.titleFamily ?? null;
  const requestedSeniority = filters.seniority ?? null;
  const from = filters.firstSeenFrom?.toISOString() ?? null;
  const to = filters.firstSeenTo?.toISOString() ?? null;
  const cursorAt = cursor?.at ?? null;
  const cursorId = cursor?.id ?? null;

  const rows = await db.$client<JobListRow[]>`
    select
      j.id,
      j.company_id as "companyId",
      left(c.name, 200) as "companyName",
      c.kind as "companyKind",
      j.source_id as "sourceId",
      left(s.name, 200) as "sourceName",
      left(j.title, 500) as title,
      left(j.title_family, 40) as "titleFamily",
      left(j.seniority, 16) as seniority,
      j.match_category as "matchCategory",
      jsonb_path_query_array(j.match_reasons, '$[0 to 19]') as "matchReasons",
      jsonb_path_query_array(j.locations, '$[0 to 19]') as locations,
      j.remote_status as "remoteStatus",
      case
        when length(j.canonical_url) <= 2048 then j.canonical_url
        else null
      end as "canonicalUrl",
      j.active,
      j.first_seen_at as "firstSeenAt",
      to_char(
        j.first_seen_at at time zone 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
      ) as "sortKey",
      j.last_seen_at as "lastSeenAt",
      j.inactive_at as "inactiveAt"
    from jobs j
    inner join companies c on c.id = j.company_id
    inner join sources s on s.id = j.source_id
    where (
      ${query}::text is null
      or strpos(lower(j.title), lower(${query}::text)) > 0
      or strpos(lower(c.name), lower(${query}::text)) > 0
      or strpos(lower(s.name), lower(${query}::text)) > 0
      or strpos(lower(j.description_text), lower(${query}::text)) > 0
    )
      and (${companyId}::uuid is null or j.company_id = ${companyId}::uuid)
      and (${companyKind}::text is null or c.kind::text = ${companyKind}::text)
      and (${active}::boolean is null or j.active = ${active}::boolean)
      and (${titleFamily}::text is null or j.title_family = ${titleFamily}::text)
      and (
        ${requestedSeniority}::text is null
        or (
          ${requestedSeniority}::text <> 'unknown'
          and j.seniority = ${requestedSeniority}::text
        )
        or (
          ${requestedSeniority}::text = 'unknown'
          and (
            j.seniority is null
            or j.seniority not in ('junior', 'mid', 'senior', 'staff', 'principal', 'lead')
          )
        )
      )
      and (${from}::timestamptz is null or j.first_seen_at >= ${from}::timestamptz)
      and (${to}::timestamptz is null or j.first_seen_at < ${to}::timestamptz)
      and (
        ${cursorAt}::timestamptz is null
        or j.first_seen_at < ${cursorAt}::timestamptz
        or (j.first_seen_at = ${cursorAt}::timestamptz and j.id < ${cursorId}::uuid)
      )
    order by j.first_seen_at desc, j.id desc
    limit ${PAGE_FETCH_SIZE}
  `;
  const hasNextPage = rows.length > PAGE_SIZE;
  const selected = rows.slice(0, PAGE_SIZE);
  const last = selected.at(-1);
  return {
    items: selected.map(mapJob),
    nextCursor: hasNextPage && last ? encodeCursor("jobs", last.sortKey, last.id) : null,
  };
}

export async function listDashboardCompanies(db: Database): Promise<CompanyOptionView[]> {
  const rows = await db.$client<CompanyOptionView[]>`
    select c.id, left(c.name, 200) as name
    from companies c
    where exists (select 1 from jobs j where j.company_id = c.id)
    order by lower(c.name), c.id
    limit ${COMPANY_OPTION_LIMIT}
  `;
  return rows.map((row) => ({ id: row.id, name: boundedText(row.name, 200) ?? "Unknown company" }));
}

type JobDetailRow = JobRow & {
  compensationMin: unknown;
  compensationMax: unknown;
  compensationCurrency: unknown;
  compensationInterval: unknown;
  compensationText: unknown;
  descriptionHtml: string;
  descriptionText: string;
  minimumRequirements: unknown;
  preferredQualifications: unknown;
  qualificationConfidence: unknown;
  sourcePostedAt: unknown;
  sourceUpdatedAt: unknown;
  sourceValidThrough: unknown;
};

type VersionRow = {
  id: string;
  sourceScanId: string;
  scanRunId: string;
  scanStatus: ScanStatus;
  contentHash: string;
  locations: unknown;
  compensationMin: unknown;
  compensationMax: unknown;
  compensationCurrency: unknown;
  compensationInterval: unknown;
  compensationText: unknown;
  descriptionHtml: string;
  descriptionText: string;
  minimumRequirements: unknown;
  preferredQualifications: unknown;
  qualificationConfidence: unknown;
  sourcePostedAt: unknown;
  sourceUpdatedAt: unknown;
  sourceValidThrough: unknown;
  observedAt: unknown;
};

type EventRow = {
  id: string;
  scanRunId: string;
  sourceScanId: string;
  eventType: JobEventView["eventType"];
  matchCategory: JobEventView["matchCategory"];
  scanRuntime: SourceRuntime;
  scanTrigger: ScanTrigger;
  scanStatus: ScanStatus;
  createdAt: unknown;
};

function detailFields(row: JobDetailRow | VersionRow) {
  return {
    compensationMin: nullableNumber(row.compensationMin),
    compensationMax: nullableNumber(row.compensationMax),
    compensationCurrency: boundedText(row.compensationCurrency, 12),
    compensationInterval: boundedText(row.compensationInterval, 24),
    compensationText: boundedText(row.compensationText, 1_000),
    descriptionHtml: sanitizeDescriptionHtml(row.descriptionHtml),
    descriptionText: row.descriptionText.slice(0, MAX_DESCRIPTION_TEXT_LENGTH),
    minimumRequirements: boundedStringArray(row.minimumRequirements, 50),
    preferredQualifications: boundedStringArray(row.preferredQualifications, 50),
    qualificationConfidence: qualificationConfidence(row.qualificationConfidence),
    sourcePostedAt: nullableDate(row.sourcePostedAt),
    sourceUpdatedAt: nullableDate(row.sourceUpdatedAt),
    sourceValidThrough: nullableDate(row.sourceValidThrough),
  };
}

export async function getDashboardJob(
  db: Database,
  jobId: string,
): Promise<DashboardJobDetailView | null> {
  if (!z.uuid().safeParse(jobId).success) return invalid();
  const rows = await db.$client<JobDetailRow[]>`
    select
      j.id,
      j.company_id as "companyId",
      left(c.name, 200) as "companyName",
      c.kind as "companyKind",
      j.source_id as "sourceId",
      left(s.name, 200) as "sourceName",
      left(j.title, 500) as title,
      left(j.title_family, 40) as "titleFamily",
      left(j.seniority, 16) as seniority,
      j.match_category as "matchCategory",
      jsonb_path_query_array(j.match_reasons, '$[0 to 19]') as "matchReasons",
      jsonb_path_query_array(j.locations, '$[0 to 19]') as locations,
      j.remote_status as "remoteStatus",
      case
        when length(j.canonical_url) <= 2048 then j.canonical_url
        else null
      end as "canonicalUrl",
      j.active,
      j.first_seen_at as "firstSeenAt",
      j.last_seen_at as "lastSeenAt",
      j.inactive_at as "inactiveAt",
      j.compensation_min as "compensationMin",
      j.compensation_max as "compensationMax",
      left(j.compensation_currency, 12) as "compensationCurrency",
      left(j.compensation_interval, 24) as "compensationInterval",
      left(j.compensation_text, 1000) as "compensationText",
      left(j.description_html, ${MAX_DESCRIPTION_HTML_LENGTH}) as "descriptionHtml",
      left(j.description_text, ${MAX_DESCRIPTION_TEXT_LENGTH}) as "descriptionText",
      jsonb_path_query_array(j.minimum_requirements, '$[0 to 49]') as "minimumRequirements",
      jsonb_path_query_array(j.preferred_qualifications, '$[0 to 49]') as "preferredQualifications",
      j.qualification_confidence as "qualificationConfidence",
      j.source_posted_at as "sourcePostedAt",
      j.source_updated_at as "sourceUpdatedAt",
      j.source_valid_through as "sourceValidThrough"
    from jobs j
    inner join companies c on c.id = j.company_id
    inner join sources s on s.id = j.source_id
    where j.id = ${jobId}::uuid
    limit 1
  `;
  const row = rows[0];
  if (!row) return null;

  const [versionRows, eventRows] = await Promise.all([
    db.$client<VersionRow[]>`
      select
        v.id,
        v.source_scan_id as "sourceScanId",
        ss.scan_run_id as "scanRunId",
        sr.status as "scanStatus",
        left(v.content_hash, 128) as "contentHash",
        jsonb_path_query_array(v.locations, '$[0 to 19]') as locations,
        v.compensation_min as "compensationMin",
        v.compensation_max as "compensationMax",
        left(v.compensation_currency, 12) as "compensationCurrency",
        left(v.compensation_interval, 24) as "compensationInterval",
        left(v.compensation_text, 1000) as "compensationText",
        left(v.description_html, ${MAX_DESCRIPTION_HTML_LENGTH}) as "descriptionHtml",
        left(v.description_text, ${MAX_DESCRIPTION_TEXT_LENGTH}) as "descriptionText",
        jsonb_path_query_array(v.minimum_requirements, '$[0 to 49]') as "minimumRequirements",
        jsonb_path_query_array(v.preferred_qualifications, '$[0 to 49]') as "preferredQualifications",
        v.qualification_confidence as "qualificationConfidence",
        v.source_posted_at as "sourcePostedAt",
        v.source_updated_at as "sourceUpdatedAt",
        v.source_valid_through as "sourceValidThrough",
        v.observed_at as "observedAt"
      from job_versions v
      inner join source_scans ss on ss.id = v.source_scan_id
      inner join scan_runs sr on sr.id = ss.scan_run_id
      where v.job_id = ${jobId}::uuid
      order by v.observed_at desc, v.id desc
      limit ${VERSION_LIMIT + 1}
    `,
    db.$client<EventRow[]>`
      select
        e.id,
        e.scan_run_id as "scanRunId",
        e.source_scan_id as "sourceScanId",
        e.event_type as "eventType",
        e.match_category as "matchCategory",
        sr.runtime as "scanRuntime",
        sr.trigger as "scanTrigger",
        sr.status as "scanStatus",
        e.created_at as "createdAt"
      from job_events e
      inner join scan_runs sr on sr.id = e.scan_run_id
      where e.job_id = ${jobId}::uuid
      order by e.created_at desc, e.id desc
      limit ${EVENT_LIMIT + 1}
    `,
  ]);

  return {
    ...mapJob(row),
    ...detailFields(row),
    versions: versionRows.slice(0, VERSION_LIMIT).map((version) => ({
      id: version.id,
      sourceScanId: version.sourceScanId,
      scanRunId: version.scanRunId,
      scanStatus: version.scanStatus,
      contentHash: version.contentHash,
      locations: locationLabels(version.locations),
      ...detailFields(version),
      observedAt: requiredDate(version.observedAt),
    })),
    versionsTruncated: versionRows.length > VERSION_LIMIT,
    events: eventRows.slice(0, EVENT_LIMIT).map((event) => ({
      ...event,
      createdAt: requiredDate(event.createdAt),
    })),
    eventsTruncated: eventRows.length > EVENT_LIMIT,
  };
}

type ScanRow = {
  id: string;
  runtime: SourceRuntime;
  trigger: ScanTrigger;
  slot: string | null;
  localDate: string | null;
  status: ScanStatus;
  startedAt: unknown;
  finishedAt: unknown;
  expectedSources: unknown;
  completedSources: unknown;
  explicitSucceeded: unknown;
  explicitFailed: unknown;
  completeOutcomes: unknown;
  totalOutcomes: unknown;
  sortKey: unknown;
};

function mapScanRun(row: ScanRow): ScanRunView {
  const expectedSources = nonnegativeInteger(row.expectedSources);
  const completedSources = nonnegativeInteger(row.totalOutcomes);
  const durableSucceeded = Math.min(nonnegativeInteger(row.completeOutcomes), completedSources);
  const durableFailed = completedSources - durableSucceeded;
  const explicitSucceeded =
    row.explicitSucceeded === null ? null : nonnegativeInteger(row.explicitSucceeded);
  const explicitFailed =
    row.explicitFailed === null ? null : nonnegativeInteger(row.explicitFailed);
  const coherentTerminalSummary =
    row.status !== "running" &&
    explicitSucceeded !== null &&
    explicitFailed !== null &&
    completedSources <= expectedSources &&
    explicitSucceeded === durableSucceeded &&
    explicitFailed === durableFailed;
  const sourcesSucceeded = coherentTerminalSummary ? explicitSucceeded : durableSucceeded;
  const sourcesFailed = coherentTerminalSummary ? explicitFailed : durableFailed;
  const startedAt = requiredDate(row.startedAt);
  const finishedAt = nullableDate(row.finishedAt);
  return {
    id: row.id,
    runtime: row.runtime,
    trigger: row.trigger,
    slot: boundedText(row.slot, 64),
    localDate: boundedText(row.localDate, 10),
    status: row.status,
    startedAt,
    finishedAt,
    durationMs: finishedAt ? Math.max(0, finishedAt.getTime() - startedAt.getTime()) : null,
    expectedSources,
    completedSources,
    sourcesSucceeded,
    sourcesFailed,
  };
}

async function scanRows(
  db: Database,
  input: { cursor: CursorValue | null; id: string | null; limit: number },
): Promise<ScanRow[]> {
  const cursorAt = input.cursor?.at ?? null;
  const cursorId = input.cursor?.id ?? null;
  return db.$client<ScanRow[]>`
    with selected_runs as materialized (
      select sr.*
      from scan_runs sr
      where (${input.id}::uuid is null or sr.id = ${input.id}::uuid)
        and (
          ${cursorAt}::timestamptz is null
          or sr.started_at < ${cursorAt}::timestamptz
          or (sr.started_at = ${cursorAt}::timestamptz and sr.id < ${cursorId}::uuid)
        )
      order by sr.started_at desc, sr.id desc
      limit ${input.limit}
    ),
    outcome_counts as (
      select
        ss.scan_run_id,
        count(distinct ss.source_id)::int as total_outcomes,
        count(distinct ss.source_id) filter (where ss.complete)::int as complete_outcomes
      from source_scans ss
      inner join selected_runs selected on selected.id = ss.scan_run_id
      group by ss.scan_run_id
    )
    select
      sr.id,
      sr.runtime,
      sr.trigger,
      left(sr.slot, 64) as slot,
      sr.local_date::text as "localDate",
      sr.status,
      sr.started_at as "startedAt",
      to_char(
        sr.started_at at time zone 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
      ) as "sortKey",
      sr.finished_at as "finishedAt",
      sr.expected_sources as "expectedSources",
      sr.completed_sources as "completedSources",
      case
        when sr.summary->>'sourcesSucceeded' ~ '^[0-9]{1,9}$'
          then (sr.summary->>'sourcesSucceeded')::int
        else null
      end as "explicitSucceeded",
      case
        when sr.summary->>'sourcesFailed' ~ '^[0-9]{1,9}$'
          then (sr.summary->>'sourcesFailed')::int
        else null
      end as "explicitFailed",
      coalesce(oc.complete_outcomes, 0)::int as "completeOutcomes",
      coalesce(oc.total_outcomes, 0)::int as "totalOutcomes"
    from selected_runs sr
    left join outcome_counts oc on oc.scan_run_id = sr.id
    order by sr.started_at desc, sr.id desc
  `;
}

export async function listScanRuns(db: Database, cursorValue?: string): Promise<PaginatedScanRuns> {
  const cursor = cursorValue === undefined ? null : decodeCursor(cursorValue, "scans");
  const rows = await scanRows(db, { cursor, id: null, limit: PAGE_FETCH_SIZE });
  const hasNextPage = rows.length > PAGE_SIZE;
  const selected = rows.slice(0, PAGE_SIZE);
  const last = selected.at(-1);
  return {
    items: selected.map(mapScanRun),
    nextCursor: hasNextPage && last ? encodeCursor("scans", last.sortKey, last.id) : null,
  };
}

type OutcomeRow = {
  id: string;
  sourceId: string;
  sourceName: string;
  companyName: string;
  adapterType: string;
  status: SourceStatus;
  complete: boolean;
  startedAt: unknown;
  finishedAt: unknown;
  durationMs: unknown;
  observedCount: unknown;
  diagnostics: unknown;
  rawDiagnosticsTruncated: unknown;
  totalOutcomes: unknown;
};

export async function getScanRunDetail(
  db: Database,
  scanRunId: string,
): Promise<ScanRunDetailView | null> {
  if (!z.uuid().safeParse(scanRunId).success) return invalid();
  const runs = await scanRows(db, { cursor: null, id: scanRunId, limit: 1 });
  const run = runs[0];
  if (!run) return null;
  const rows = await db.$client<OutcomeRow[]>`
    select
      ss.id,
      ss.source_id as "sourceId",
      left(s.name, 200) as "sourceName",
      left(c.name, 200) as "companyName",
      left(ss.adapter_type, 80) as "adapterType",
      ss.status,
      ss.complete,
      ss.started_at as "startedAt",
      ss.finished_at as "finishedAt",
      ss.duration_ms as "durationMs",
      ss.observed_count as "observedCount",
      diagnostic_summary.diagnostics,
      diagnostic_summary.raw_diagnostics_truncated as "rawDiagnosticsTruncated",
      count(*) over ()::int as "totalOutcomes"
    from source_scans ss
    inner join sources s on s.id = ss.source_id
    inner join companies c on c.id = s.company_id
    left join lateral (
      select
        coalesce(
          jsonb_agg(
            jsonb_build_object(
              'category', case
                when jsonb_typeof(entry.value) = 'object'
                  and jsonb_typeof(entry.value->'category') = 'string'
                  and octet_length(entry.value->>'category') between 1 and 80
                  then entry.value->>'category'
                else null
              end,
              'message', case
                when jsonb_typeof(entry.value) = 'object'
                  and jsonb_typeof(entry.value->'message') = 'string'
                  and octet_length(entry.value->>'message') between 1 and ${MAX_DIAGNOSTIC_MESSAGE_BYTES}
                  then entry.value->>'message'
                else null
              end,
              'retryable', case
                when jsonb_typeof(entry.value) = 'object'
                  and jsonb_typeof(entry.value->'retryable') = 'boolean'
                  then entry.value->'retryable'
                else null
              end
            )
            order by entry.ordinality
          ) filter (where entry.ordinality is not null),
          '[]'::jsonb
        ) as diagnostics,
        bounded.raw_diagnostics_truncated
      from lateral (
        select
          case
            when jsonb_typeof(ss.diagnostics) = 'array'
              then jsonb_path_query_array(
                ss.diagnostics,
                ${`$[0 to ${DIAGNOSTIC_RAW_LIMIT - 1}]`}::jsonpath
              )
            else '[]'::jsonb
          end as raw_diagnostics,
          case
            when jsonb_typeof(ss.diagnostics) = 'array'
              then jsonb_array_length(ss.diagnostics) > ${DIAGNOSTIC_RAW_LIMIT}
            else false
          end as raw_diagnostics_truncated
      ) bounded
      left join lateral jsonb_array_elements(bounded.raw_diagnostics)
        with ordinality as entry(value, ordinality) on true
      group by bounded.raw_diagnostics_truncated
    ) diagnostic_summary on true
    where ss.scan_run_id = ${scanRunId}::uuid
    order by lower(c.name), lower(s.name), ss.id
    limit ${SOURCE_OUTCOME_LIMIT + 1}
  `;
  const totalOutcomes = rows[0]
    ? nonnegativeInteger(rows[0].totalOutcomes)
    : nonnegativeInteger(run.totalOutcomes);
  const view = mapScanRun(run);
  return {
    ...view,
    outcomes: rows.slice(0, SOURCE_OUTCOME_LIMIT).map((row) => {
      const diagnostics = diagnosticViews(row.diagnostics, row.rawDiagnosticsTruncated === true);
      return {
        id: row.id,
        sourceId: row.sourceId,
        sourceName: boundedText(row.sourceName, 200) ?? "Unknown source",
        companyName: boundedText(row.companyName, 200) ?? "Unknown company",
        adapterType: boundedText(row.adapterType, 80) ?? "Unknown adapter",
        status: row.status,
        complete: row.complete,
        startedAt: requiredDate(row.startedAt),
        finishedAt: requiredDate(row.finishedAt),
        durationMs: nonnegativeInteger(row.durationMs),
        observedCount: nonnegativeInteger(row.observedCount),
        ...diagnostics,
      };
    }),
    outcomesTruncated: totalOutcomes > SOURCE_OUTCOME_LIMIT,
    missingOutcomeCount: Math.max(0, view.expectedSources - totalOutcomes),
  };
}

type NotificationRow = {
  id: string;
  type: "immediate" | "digest";
  status: DeliveryStatus;
  attempts: unknown;
  nextAttemptAt: unknown;
  lastError: unknown;
  historyError: unknown;
  recipient: unknown;
  snapshotRecipient: unknown;
  resendMessageId: unknown;
  historyScanRunId: unknown;
  payloadScanRunId: unknown;
  historyJobIds: unknown;
  payloadJobIds: unknown;
  digestJobIds: unknown;
  createdAt: unknown;
  sentAt: unknown;
  sortKey: unknown;
};

function validUuid(value: unknown): string | null {
  return typeof value === "string" && z.uuid().safeParse(value).success ? value : null;
}

function uuidArray(...values: unknown[]): string[] {
  const ids = values.flatMap((value) => (Array.isArray(value) ? value : []));
  return [...new Set(ids.flatMap((value) => (validUuid(value) ? [value as string] : [])))].slice(
    0,
    100,
  );
}

function mapNotification(row: NotificationRow): NotificationView {
  const historyIds = uuidArray(row.historyJobIds);
  const recipient = boundedText(row.recipient, 320) ?? boundedText(row.snapshotRecipient, 320);
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    attempts: nonnegativeInteger(row.attempts),
    nextAttemptAt:
      row.status === "pending" || row.status === "sending" ? nullableDate(row.nextAttemptAt) : null,
    error: boundedText(row.lastError, 500) ?? boundedText(row.historyError, 500),
    recipient,
    resendMessageId: boundedText(row.resendMessageId, 200),
    scanRunId: validUuid(row.historyScanRunId) ?? validUuid(row.payloadScanRunId),
    jobIds: historyIds.length > 0 ? historyIds : uuidArray(row.payloadJobIds, row.digestJobIds),
    createdAt: requiredDate(row.createdAt),
    sentAt: nullableDate(row.sentAt),
  };
}

export async function listNotifications(
  db: Database,
  cursorValue?: string,
): Promise<PaginatedNotifications> {
  const cursor = cursorValue === undefined ? null : decodeCursor(cursorValue, "notifications");
  const cursorAt = cursor?.at ?? null;
  const cursorId = cursor?.id ?? null;
  const rows = await db.$client<NotificationRow[]>`
    select
      o.id,
      o.type,
      o.status,
      o.attempts,
      o.next_attempt_at as "nextAttemptAt",
      left(o.last_error, 500) as "lastError",
      left(n.error_message, 500) as "historyError",
      left(n.recipient, 320) as recipient,
      case
        when jsonb_typeof(o.materialized_message) = 'object'
          then left(o.materialized_message->>'to', 320)
        else null
      end as "snapshotRecipient",
      left(n.resend_message_id, 200) as "resendMessageId",
      n.scan_run_id as "historyScanRunId",
      left(o.payload->>'scanRunId', 36) as "payloadScanRunId",
      jsonb_path_query_array(n.job_ids, '$[0 to 99]') as "historyJobIds",
      jsonb_path_query_array(o.payload, '$.jobIds[0 to 99]') as "payloadJobIds",
      (
        jsonb_path_query_array(o.payload, '$.applyNowJobs[0 to 99].id')
        || jsonb_path_query_array(o.payload, '$.goalJobs[0 to 99].id')
        || jsonb_path_query_array(o.payload, '$.inactivatedJobs[0 to 99].id')
      ) as "digestJobIds",
      o.created_at as "createdAt",
      to_char(
        o.created_at at time zone 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
      ) as "sortKey",
      n.sent_at as "sentAt"
    from notification_outbox o
    left join notifications n on n.outbox_id = o.id
    where (
      ${cursorAt}::timestamptz is null
      or o.created_at < ${cursorAt}::timestamptz
      or (o.created_at = ${cursorAt}::timestamptz and o.id < ${cursorId}::uuid)
    )
    order by o.created_at desc, o.id desc
    limit ${PAGE_FETCH_SIZE}
  `;
  const hasNextPage = rows.length > PAGE_SIZE;
  const selected = rows.slice(0, PAGE_SIZE);
  const last = selected.at(-1);
  return {
    items: selected.map(mapNotification),
    nextCursor: hasNextPage && last ? encodeCursor("notifications", last.sortKey, last.id) : null,
  };
}
