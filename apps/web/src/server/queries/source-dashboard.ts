import { DiagnosticSchema } from "@job-monitor/core";
import {
  findSourceWithCompanyById,
  type CompanyKind,
  type Database,
  type ScanStatus,
  type SourceRuntime,
  type SourceStatus,
} from "@job-monitor/db";

export type DiagnosticView = { category: string; message: string };

export type ScanSummaryView = {
  id: string;
  status: Exclude<ScanStatus, "running">;
  startedAt: Date;
  finishedAt: Date;
  sourcesSucceeded: number;
  sourcesFailed: number;
};

export type AttentionSourceView = {
  id: string;
  companyName: string;
  sourceName: string;
  status: Exclude<SourceStatus, "healthy">;
  diagnostics: DiagnosticView[];
};

export type HealthTotals = Record<SourceStatus, number>;

export type OverviewDashboardView = {
  lastLightweightScan: ScanSummaryView | null;
  lastBrowserScan: ScanSummaryView | null;
  lastDeliveredDigestAt: Date | null;
  discoveryWindowStartedAt: Date;
  newStandardJobs: number;
  newGoalJobs: number;
  healthTotals: HealthTotals;
  attentionSources: AttentionSourceView[];
};

export type SourceListView = {
  id: string;
  companyName: string;
  sourceName: string;
  url: string;
  adapterType: string;
  runtime: SourceRuntime;
  status: SourceStatus;
  lastAttemptedAt: Date | null;
  lastSucceededAt: Date | null;
  latestDurationMs: number | null;
  latestObservedCount: number | null;
  lastMatchAt: Date | null;
};

export type SourceDetailView = SourceListView & {
  companyKind: CompanyKind;
  detectedAdapterType: string;
  detectedRuntime: SourceRuntime;
  detectionConfidence: "high" | "medium" | "low";
  adapterConfig: Record<string, unknown>;
  classificationDiagnostics: DiagnosticView[];
  adapterOverrideType: string | null;
  runtimeOverride: SourceRuntime | null;
  active: boolean;
  consecutiveFailures: number;
  consecutiveBudgetFailures: number;
  latestScanStatus: SourceStatus | null;
  latestScanFinishedAt: Date | null;
  latestScanDiagnostics: DiagnosticView[];
};

const SOURCE_LIST_LIMIT = 250;
const ATTENTION_LIMIT = 50;
const statuses: SourceStatus[] = [
  "healthy",
  "warning",
  "failing",
  "unsupported",
  "policy_blocked",
  "cost_blocked",
  "paused",
];

type DigestRow = { sentAt: Date | null; payload: unknown };
type RawDigestRow = { sentAt: Date | string | null; payload: unknown };
type CountRow = { standardCount: number; goalCount: number };
type HealthRow = { status: SourceStatus; count: number };
type AttentionRow = {
  id: string;
  companyName: string;
  sourceName: string;
  status: Exclude<SourceStatus, "healthy">;
  classificationDiagnostics: unknown;
  latestDiagnostics: unknown;
};
type SourceListRow = Omit<SourceListView, "lastAttemptedAt" | "lastSucceededAt" | "lastMatchAt"> & {
  lastAttemptedAt: Date | string | null;
  lastSucceededAt: Date | string | null;
  lastMatchAt: Date | string | null;
};

function nonnegativeNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function nullableDate(value: Date | string | null): Date | null {
  if (value === null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function terminalScanView(
  row:
    | {
        id: string;
        status: ScanStatus;
        startedAt: Date;
        finishedAt: Date | null;
        expectedSources: number;
        completedSources: number;
        summary: Record<string, unknown>;
      }
    | undefined,
): ScanSummaryView | null {
  if (!row || row.status === "running" || row.finishedAt === null) return null;
  const explicitSucceeded = row.summary.sourcesSucceeded;
  const explicitFailed = row.summary.sourcesFailed;
  return {
    id: row.id,
    status: row.status,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    sourcesSucceeded:
      typeof explicitSucceeded === "number"
        ? nonnegativeNumber(explicitSucceeded)
        : row.completedSources,
    sourcesFailed:
      typeof explicitFailed === "number"
        ? nonnegativeNumber(explicitFailed)
        : Math.max(0, row.expectedSources - row.completedSources),
  };
}

function diagnosticViews(value: unknown): DiagnosticView[] {
  if (!Array.isArray(value)) return [];
  const output: DiagnosticView[] = [];
  for (const candidate of value) {
    const parsed = DiagnosticSchema.safeParse(candidate);
    if (!parsed.success) continue;
    output.push({
      category: parsed.data.category,
      message: parsed.data.message.slice(0, 240),
    });
    if (output.length === 3) break;
  }
  return output;
}

function latestDigestCutoff(row: DigestRow | undefined, now: Date): Date | null {
  if (
    !row ||
    row.payload === null ||
    typeof row.payload !== "object" ||
    Array.isArray(row.payload)
  ) {
    return null;
  }
  const window = (row.payload as Record<string, unknown>).window;
  if (window === null || typeof window !== "object" || Array.isArray(window)) return null;
  const value = (window as Record<string, unknown>).to;
  if (typeof value !== "string") return null;
  const cutoff = new Date(value);
  if (
    Number.isNaN(cutoff.getTime()) ||
    cutoff.toISOString() !== value ||
    cutoff.getTime() > now.getTime()
  ) {
    return null;
  }
  return cutoff;
}

function detectionConfidence(
  adapterType: string,
  diagnostics: readonly DiagnosticView[],
): "high" | "medium" | "low" {
  if (adapterType === "greenhouse" || adapterType === "lever" || adapterType === "ashby") {
    return "high";
  }
  if (adapterType === "playwright") return "medium";
  if (adapterType === "static-html") {
    return diagnostics.some(({ category }) => category === "markup_changed") ? "medium" : "high";
  }
  return diagnostics.some(({ category }) =>
    ["browser_blocked", "captcha_detected", "policy_disallowed", "payload_invalid"].includes(
      category,
    ),
  )
    ? "high"
    : "low";
}

async function latestTerminalScan(db: Database, runtime: SourceRuntime) {
  return db.query.scanRuns.findFirst({
    where: (table, { and, eq, isNotNull, ne }) =>
      and(eq(table.runtime, runtime), ne(table.status, "running"), isNotNull(table.finishedAt)),
    orderBy: (table, { desc }) => [desc(table.finishedAt), desc(table.id)],
  });
}

async function latestDeliveredDigest(db: Database): Promise<DigestRow | undefined> {
  const rows = await db.$client<RawDigestRow[]>`
    select n.sent_at as "sentAt", o.payload
    from notifications n
    inner join notification_outbox o on o.id = n.outbox_id
    where n.type = 'digest'
      and n.status = 'delivered'
      and o.type = 'digest'
      and o.status = 'delivered'
    order by n.sent_at desc nulls last, n.id desc
    limit 1
  `;
  const row = rows[0];
  return row ? { sentAt: nullableDate(row.sentAt), payload: row.payload } : undefined;
}

async function discoveryCounts(db: Database, from: Date, to: Date): Promise<CountRow> {
  const fromIso = from.toISOString();
  const toIso = to.toISOString();
  const rows = await db.$client<CountRow[]>`
    select
      count(*) filter (where match_category = 'apply_now')::int as "standardCount",
      count(*) filter (where match_category = 'goal')::int as "goalCount"
    from job_events
    where event_type = 'discovered'
      and created_at > ${fromIso}::timestamptz
      and created_at <= ${toIso}::timestamptz
  `;
  return rows[0] ?? { standardCount: 0, goalCount: 0 };
}

async function sourceHealthTotals(db: Database): Promise<HealthTotals> {
  const rows = await db.$client<HealthRow[]>`
    select status, count(*)::int as count
    from sources
    where archived_at is null
    group by status
  `;
  const totals = Object.fromEntries(statuses.map((status) => [status, 0])) as HealthTotals;
  for (const row of rows) totals[row.status] = row.count;
  return totals;
}

async function attentionSourceRows(db: Database): Promise<AttentionSourceView[]> {
  const rows = await db.$client<AttentionRow[]>`
    select
      s.id,
      c.name as "companyName",
      s.name as "sourceName",
      s.status,
      s.classification_diagnostics as "classificationDiagnostics",
      latest.diagnostics as "latestDiagnostics"
    from sources s
    inner join companies c on c.id = s.company_id and c.archived_at is null
    left join lateral (
      select ss.diagnostics
      from source_scans ss
      where ss.source_id = s.id
      order by ss.finished_at desc, ss.id desc
      limit 1
    ) latest on true
    where s.archived_at is null and s.status <> 'healthy'
    order by
      case s.status
        when 'failing' then 1
        when 'policy_blocked' then 2
        when 'cost_blocked' then 3
        when 'unsupported' then 4
        when 'warning' then 5
        else 6
      end,
      lower(c.name),
      s.id
    limit ${ATTENTION_LIMIT}
  `;
  return rows.map((row) => {
    const latest = diagnosticViews(row.latestDiagnostics);
    return {
      id: row.id,
      companyName: row.companyName,
      sourceName: row.sourceName,
      status: row.status,
      diagnostics: latest.length > 0 ? latest : diagnosticViews(row.classificationDiagnostics),
    };
  });
}

export async function loadOverviewDashboard(
  db: Database,
  now: Date,
): Promise<OverviewDashboardView> {
  const [lightweight, browser, digest, healthTotals, attentionSources] = await Promise.all([
    latestTerminalScan(db, "vercel"),
    latestTerminalScan(db, "github_actions"),
    latestDeliveredDigest(db),
    sourceHealthTotals(db),
    attentionSourceRows(db),
  ]);
  const cutoff = latestDigestCutoff(digest, now) ?? new Date(now.getTime() - 86_400_000);
  const counts = await discoveryCounts(db, cutoff, now);
  return {
    lastLightweightScan: terminalScanView(lightweight),
    lastBrowserScan: terminalScanView(browser),
    lastDeliveredDigestAt: digest?.sentAt ?? null,
    discoveryWindowStartedAt: cutoff,
    newStandardJobs: counts.standardCount,
    newGoalJobs: counts.goalCount,
    healthTotals,
    attentionSources,
  };
}

export async function loadSourceList(db: Database): Promise<SourceListView[]> {
  const rows = await db.$client<SourceListRow[]>`
    select
      s.id,
      c.name as "companyName",
      s.name as "sourceName",
      s.url,
      s.adapter_type as "adapterType",
      s.runtime,
      s.status,
      s.last_attempted_at as "lastAttemptedAt",
      s.last_succeeded_at as "lastSucceededAt",
      latest.duration_ms as "latestDurationMs",
      latest.observed_count as "latestObservedCount",
      s.last_match_at as "lastMatchAt"
    from sources s
    inner join companies c on c.id = s.company_id and c.archived_at is null
    left join lateral (
      select ss.duration_ms, ss.observed_count
      from source_scans ss
      where ss.source_id = s.id
      order by ss.finished_at desc, ss.id desc
      limit 1
    ) latest on true
    where s.archived_at is null
    order by lower(c.name), lower(s.name), s.id
    limit ${SOURCE_LIST_LIMIT}
  `;
  return rows.map((row) => ({
    ...row,
    lastAttemptedAt: nullableDate(row.lastAttemptedAt),
    lastSucceededAt: nullableDate(row.lastSucceededAt),
    lastMatchAt: nullableDate(row.lastMatchAt),
  }));
}

export async function loadSourceDetail(
  db: Database,
  sourceId: string,
): Promise<SourceDetailView | null> {
  const source = await findSourceWithCompanyById(db, sourceId);
  if (!source) return null;
  const latest = await db.query.sourceScans.findFirst({
    where: (table, { eq }) => eq(table.sourceId, source.id),
    orderBy: (table, { desc }) => [desc(table.finishedAt), desc(table.id)],
  });
  const classificationDiagnostics = diagnosticViews(source.classificationDiagnostics);
  return {
    id: source.id,
    companyName: source.company.name,
    companyKind: source.company.kind,
    sourceName: source.name,
    url: source.url,
    detectedAdapterType: source.detectedAdapterType,
    detectedRuntime: source.detectedRuntime,
    detectionConfidence: detectionConfidence(source.detectedAdapterType, classificationDiagnostics),
    adapterType: source.adapterType,
    adapterConfig: source.adapterConfig,
    runtime: source.runtime,
    classificationDiagnostics,
    adapterOverrideType: source.adapterOverrideType,
    runtimeOverride: source.runtimeOverride,
    status: source.status,
    active: source.active,
    lastAttemptedAt: source.lastAttemptedAt,
    lastSucceededAt: source.lastSucceededAt,
    latestDurationMs: latest?.durationMs ?? null,
    latestObservedCount: latest?.observedCount ?? null,
    lastMatchAt: source.lastMatchAt,
    consecutiveFailures: source.consecutiveFailures,
    consecutiveBudgetFailures: source.consecutiveBudgetFailures,
    latestScanStatus: latest?.status ?? null,
    latestScanFinishedAt: latest?.finishedAt ?? null,
    latestScanDiagnostics: diagnosticViews(latest?.diagnostics),
  };
}
