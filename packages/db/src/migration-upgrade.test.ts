import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { applyDatabaseMigrations, createDatabase, type Database } from "./client";

const historicalJournal = {
  version: "7",
  dialect: "postgresql",
  entries: [
    {
      idx: 0,
      version: "7",
      when: 1787773630467,
      tag: "0000_initial",
      breakpoints: true,
    },
  ],
};

const currentMigrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));
const databaseUrl = process.env.TEST_DATABASE_URL;

if (!databaseUrl) {
  throw new Error("TEST_DATABASE_URL is required for database tests");
}

let adminDb: Database | undefined;
let upgradeDb: Database | undefined;
let upgradeDatabaseName: string | undefined;
let historicalMigrationsFolder: string | undefined;

function urlForDatabase(name: string): string {
  const url = new URL(databaseUrl!);
  url.pathname = `/${name}`;
  return url.toString();
}

async function createHistoricalMigrationFolder(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "job-monitor-426d397-migrations-"));
  await mkdir(join(folder, "meta"));

  // 0000 is an immutable artifact from 426d397. Only the historical journal is
  // reconstructed here so this test can apply that exact release state first.
  await cp(join(currentMigrationsFolder, "0000_initial.sql"), join(folder, "0000_initial.sql"));
  await writeFile(
    join(folder, "meta", "_journal.json"),
    `${JSON.stringify(historicalJournal, null, 2)}\n`,
  );

  return folder;
}

afterEach(async () => {
  await upgradeDb?.close();
  upgradeDb = undefined;

  if (adminDb && upgradeDatabaseName) {
    await adminDb.$client.unsafe(`DROP DATABASE IF EXISTS "${upgradeDatabaseName}"`);
  }
  await adminDb?.close();
  adminDb = undefined;
  upgradeDatabaseName = undefined;

  if (historicalMigrationsFolder) {
    await rm(historicalMigrationsFolder, { recursive: true, force: true });
  }
  historicalMigrationsFolder = undefined;
});

describe("database migration upgrades", () => {
  it("upgrades the exact 426d397 migration state once and removes its legacy URL authority", async () => {
    upgradeDatabaseName = `job_monitor_upgrade_${randomUUID().replaceAll("-", "")}`;
    adminDb = createDatabase(urlForDatabase("postgres"));
    await adminDb.$client.unsafe(`CREATE DATABASE "${upgradeDatabaseName}"`);

    historicalMigrationsFolder = await createHistoricalMigrationFolder();
    upgradeDb = createDatabase(urlForDatabase(upgradeDatabaseName));
    await applyDatabaseMigrations(upgradeDb, historicalMigrationsFolder);

    const [historicalState] = await upgradeDb.$client<
      { legacy_constraint: boolean; migration_count: number }[]
    >`
      select
        exists(
          select 1
          from pg_constraint
          where conrelid = 'sources'::regclass
            and conname = 'sources_url_canonical'
        ) as legacy_constraint,
        (select count(*)::integer from drizzle.__drizzle_migrations) as migration_count
    `;
    expect(historicalState).toEqual({ legacy_constraint: true, migration_count: 1 });

    await applyDatabaseMigrations(upgradeDb, currentMigrationsFolder);

    const [upgradedState] = await upgradeDb.$client<
      {
        function_name: string | null;
        legacy_constraint: boolean;
        migration_count: number;
        trigger_exists: boolean;
      }[]
    >`
      select
        to_regprocedure('normalize_source_url(text)')::text as function_name,
        exists(
          select 1
          from pg_constraint
          where conrelid = 'sources'::regclass
            and conname = 'sources_url_canonical'
        ) as legacy_constraint,
        (select count(*)::integer from drizzle.__drizzle_migrations) as migration_count,
        exists(
          select 1
          from pg_trigger
          where tgrelid = 'sources'::regclass
            and tgname = 'sources_normalize_url_trigger'
            and not tgisinternal
        ) as trigger_exists
    `;
    expect(upgradedState).toEqual({
      function_name: "normalize_source_url(text)",
      legacy_constraint: false,
      migration_count: 2,
      trigger_exists: true,
    });

    await applyDatabaseMigrations(upgradeDb, currentMigrationsFolder);
    const [{ migration_count: reappliedMigrationCount }] = await upgradeDb.$client<
      { migration_count: number }[]
    >`select count(*)::integer as migration_count from drizzle.__drizzle_migrations`;
    expect(reappliedMigrationCount).toBe(2);
  });
});
