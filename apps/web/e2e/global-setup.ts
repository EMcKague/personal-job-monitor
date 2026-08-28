import { mkdir, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { applyDatabaseMigrations, createDatabase } from "@job-monitor/db";
import { E2E_CLOCK_FILE, E2E_MAILBOX_FILE, E2E_RUNTIME_DIRECTORY, E2E_STATE_FILE } from "./paths";

export default async function globalSetup(): Promise<void> {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (!databaseUrl) throw new Error("TEST_DATABASE_URL is required for Playwright E2E");

  await rm(E2E_RUNTIME_DIRECTORY, { recursive: true, force: true });
  await mkdir(E2E_RUNTIME_DIRECTORY, { recursive: true, mode: 0o700 });
  await Promise.all([
    writeFile(E2E_STATE_FILE, JSON.stringify({ standard: "initial", goal: "job" }), {
      encoding: "utf8",
      mode: 0o600,
    }),
    writeFile(E2E_CLOCK_FILE, "2098-08-27T23:00:00.000Z\n", {
      encoding: "utf8",
      mode: 0o600,
    }),
    writeFile(E2E_MAILBOX_FILE, "", { encoding: "utf8", mode: 0o600 }),
  ]);

  const db = createDatabase(databaseUrl);
  try {
    await applyDatabaseMigrations(
      db,
      fileURLToPath(new URL("../../../packages/db/drizzle", import.meta.url)),
    );
    await db.$client.unsafe(`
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
  } finally {
    await db.close();
  }
}
