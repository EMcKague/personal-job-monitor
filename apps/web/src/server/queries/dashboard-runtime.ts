import { createDatabase, type Database } from "@job-monitor/db";
import {
  loadOverviewDashboard,
  loadSourceDetail,
  loadSourceList,
  type OverviewDashboardView,
  type SourceDetailView,
  type SourceListView,
} from "./source-dashboard";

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
