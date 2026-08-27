import { createDatabase, type Database } from "@job-monitor/db";
import {
  loadOverviewDashboard,
  loadSourceDetail,
  loadSourceList,
  type OverviewDashboardView,
  type SourceDetailView,
  type SourceListView,
} from "./source-dashboard";
import type {
  DashboardJobDetailView,
  JobFilters,
  PaginatedNotifications,
  PaginatedScanRuns,
  ScanRunDetailView,
} from "./dashboard";
import {
  getDashboardJob,
  getScanRunDetail,
  listDashboardCompanies,
  listDashboardJobs,
  listNotifications,
  listScanRuns,
} from "./dashboard";

function configuredDatabaseUrl(): string {
  const value = process.env.DATABASE_URL;
  if (!value) throw new Error("Dashboard database is not configured");
  return value;
}

async function withDashboardDatabase<T>(operation: (db: Database) => Promise<T>): Promise<T> {
  const db = createDatabase(configuredDatabaseUrl());
  try {
    return await operation(db);
  } finally {
    await db.close();
  }
}

export function readOverviewDashboard(now: Date): Promise<OverviewDashboardView> {
  return withDashboardDatabase((db) => loadOverviewDashboard(db, now));
}

export function readSourceList(): Promise<SourceListView[]> {
  return withDashboardDatabase(loadSourceList);
}

export function readSourceDetail(sourceId: string): Promise<SourceDetailView | null> {
  return withDashboardDatabase((db) => loadSourceDetail(db, sourceId));
}

export function readJobsPage(filters: JobFilters) {
  return withDashboardDatabase(async (db) => {
    const [jobs, companies] = await Promise.all([
      listDashboardJobs(db, filters),
      listDashboardCompanies(db),
    ]);
    return { jobs, companies };
  });
}

export function readJobDetail(jobId: string): Promise<DashboardJobDetailView | null> {
  return withDashboardDatabase((db) => getDashboardJob(db, jobId));
}

export function readScanRuns(cursor?: string): Promise<PaginatedScanRuns> {
  return withDashboardDatabase((db) => listScanRuns(db, cursor));
}

export function readScanRunDetail(scanRunId: string): Promise<ScanRunDetailView | null> {
  return withDashboardDatabase((db) => getScanRunDetail(db, scanRunId));
}

export function readNotifications(cursor?: string): Promise<PaginatedNotifications> {
  return withDashboardDatabase((db) => listNotifications(db, cursor));
}
