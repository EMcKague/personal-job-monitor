import { fileURLToPath } from "node:url";
import { applyDatabaseMigrations, createDatabase } from "../packages/db/src/client";

const url = process.env.TEST_DATABASE_URL;

if (!url) {
  throw new Error("TEST_DATABASE_URL is required for database tests");
}

export const testDb = createDatabase(url);

export async function applyMigrations(): Promise<void> {
  await applyDatabaseMigrations(
    testDb,
    fileURLToPath(new URL("../packages/db/drizzle", import.meta.url)),
  );
}

export async function truncateAll(): Promise<void> {
  await testDb.$client.unsafe(`
    TRUNCATE TABLE
      notifications,
      notification_outbox,
      job_events,
      job_versions,
      jobs,
      source_scans,
      scan_runs,
      sources,
      companies
    RESTART IDENTITY CASCADE
  `);
}
