import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { applyDatabaseMigrations, createDatabase, type Database } from "./client";
import { companies, sources } from "./schema";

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

async function createHistoricalDatabase(): Promise<Database> {
  upgradeDatabaseName = `job_monitor_upgrade_${randomUUID().replaceAll("-", "")}`;
  adminDb = createDatabase(urlForDatabase("postgres"));
  await adminDb.$client.unsafe(`CREATE DATABASE "${upgradeDatabaseName}"`);

  historicalMigrationsFolder = await createHistoricalMigrationFolder();
  upgradeDb = createDatabase(urlForDatabase(upgradeDatabaseName));
  await applyDatabaseMigrations(upgradeDb, historicalMigrationsFolder);
  return upgradeDb;
}

async function insertHistoricalSources(
  db: Database,
  entries: ReadonlyArray<{ label: string; url: string }>,
): Promise<void> {
  const [company] = await db
    .insert(companies)
    .values({ name: "Historical URL audit", kind: "standard" })
    .returning();
  if (!company) throw new Error("historical company was not created");

  await db.insert(sources).values(
    entries.map(({ label, url }) => ({
      companyId: company.id,
      name: label,
      url,
      detectedAdapterType: "static-html",
      detectedRuntime: "vercel" as const,
      adapterType: "static-html",
      runtime: "vercel" as const,
    })),
  );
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
  it("upgrades every representative 426d397 URL into a fixed point of the database normalizer", async () => {
    const db = await createHistoricalDatabase();

    const historicalUrls = [
      {
        label: "percent-encoded path",
        url: "https://example.com/encoded/a%20b",
        upgradedUrl: "https://example.com/encoded/a%20b",
      },
      {
        label: "internal path whitespace",
        url: "https://example.com/raw/a b",
        upgradedUrl: "https://example.com/raw/a%20b",
      },
      {
        label: "internal query whitespace",
        url: "https://example.com/query?q=a b",
        upgradedUrl: "https://example.com/query?q=a%20b",
      },
      {
        label: "malformed percent text",
        url: "https://example.com/malformed/100%remote",
        upgradedUrl: "https://example.com/malformed/100%25remote",
      },
      {
        label: "query backslash",
        url: "https://example.com/query-backslash?q=a\\b",
        upgradedUrl: "https://example.com/query-backslash?q=a%5Cb",
      },
      {
        label: "oversized numeric port",
        url: "https://example.com:65536/jobs",
        upgradedUrl: "https://example.com:65536/jobs",
      },
      {
        label: "percent-encoded backslash",
        url: "https://example.com/encoded/a%5Cb",
        upgradedUrl: "https://example.com/encoded/a%5Cb",
      },
      {
        label: "encoded dot-slash lookalike",
        url: "https://example.com/encoded/%2e%2e%2fjobs",
        upgradedUrl: "https://example.com/encoded/%2e%2e%2fjobs",
      },
    ] as const;
    await insertHistoricalSources(db, historicalUrls);

    const [company] = await db.select().from(companies).limit(1);
    if (!company) throw new Error("historical company was not found");
    const rejectedBy426d397 = [
      "http://example.com/jobs",
      "https://user@example.com/jobs",
      "https://example.com/a\\b",
      "https://example.com/a/../jobs",
      "https://example.com/a/%2e%2e/jobs",
    ];
    for (const [index, url] of rejectedBy426d397.entries()) {
      await expect(
        db.insert(sources).values({
          companyId: company.id,
          name: `historically rejected ${index}`,
          url,
          detectedAdapterType: "static-html",
          detectedRuntime: "vercel",
          adapterType: "static-html",
          runtime: "vercel",
        }),
      ).rejects.toThrow();
    }

    const [historicalState] = await db.$client<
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

    await applyDatabaseMigrations(db, currentMigrationsFolder);

    const [upgradedState] = await db.$client<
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

    const upgradedRows = await db.$client<{ label: string; normalized_url: string; url: string }[]>`
      select name as label, url, normalize_source_url(url) as normalized_url
      from sources
      order by name
    `;
    expect(upgradedRows).toEqual(
      historicalUrls
        .map(({ label, upgradedUrl }) => ({
          label,
          normalized_url: upgradedUrl,
          url: upgradedUrl,
        }))
        .sort((left, right) => left.label.localeCompare(right.label)),
    );

    await applyDatabaseMigrations(db, currentMigrationsFolder);
    const [{ migration_count: reappliedMigrationCount }] = await db.$client<
      { migration_count: number }[]
    >`select count(*)::integer as migration_count from drizzle.__drizzle_migrations`;
    expect(reappliedMigrationCount).toBe(2);
  });

  it("aborts without changing rows when legacy source URLs collide after normalization", async () => {
    const db = await createHistoricalDatabase();
    const historicalUrls = [
      { label: "raw whitespace", url: "https://example.com/collision/a b" },
      { label: "encoded whitespace", url: "https://example.com/collision/a%20b" },
    ] as const;
    await insertHistoricalSources(db, historicalUrls);

    await expect(applyDatabaseMigrations(db, currentMigrationsFolder)).rejects.toThrow(
      /source URL normalization collision/,
    );

    const [state] = await db.$client<
      { legacy_constraint: boolean; migration_count: number; urls: string[] }[]
    >`
      select
        exists(
          select 1
          from pg_constraint
          where conrelid = 'sources'::regclass
            and conname = 'sources_url_canonical'
        ) as legacy_constraint,
        (select count(*)::integer from drizzle.__drizzle_migrations) as migration_count,
        (select array_agg(url order by url) from sources) as urls
    `;
    expect(state).toEqual({
      legacy_constraint: true,
      migration_count: 1,
      urls: historicalUrls.map(({ url }) => url).sort(),
    });
  });
});
