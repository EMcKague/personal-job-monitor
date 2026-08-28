import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { applyDatabaseMigrations, createDatabase, type Database } from "./client";
import { companies, jobs, sources } from "./schema";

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

const historicalTwoEntryJournal = {
  ...historicalJournal,
  entries: [
    ...historicalJournal.entries,
    {
      idx: 1,
      version: "7",
      when: 1787774299123,
      tag: "0001_source_url_normalization",
      breakpoints: true,
    },
  ],
};

const historicalThreeEntryJournal = {
  ...historicalTwoEntryJournal,
  entries: [
    ...historicalTwoEntryJournal.entries,
    {
      idx: 2,
      version: "7",
      when: 1787780460713,
      tag: "0002_source_url_compatibility_repair",
      breakpoints: true,
    },
  ],
};

const historicalFourEntryJournal = {
  ...historicalThreeEntryJournal,
  entries: [
    ...historicalThreeEntryJournal.entries,
    {
      idx: 3,
      version: "7",
      when: 1787782449839,
      tag: "0003_job_identity_applicable_keys",
      breakpoints: true,
    },
  ],
};

const currentMigrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));
const historical3d567baFixtureFolder = fileURLToPath(
  new URL("../test-fixtures/3d567ba", import.meta.url),
);
const databaseUrl = process.env.TEST_DATABASE_URL;

type TwoEntryCollisionState = {
  function_definition: string;
  legacy_constraint: boolean;
  migration_count: number;
  rows: Array<{ id: string; name: string; url: string }>;
};

if (!databaseUrl) {
  throw new Error("TEST_DATABASE_URL is required for database tests");
}

let adminDb: Database | undefined;
let upgradeDb: Database | undefined;
let upgradeDatabaseName: string | undefined;
const historicalMigrationsFolders: string[] = [];

function urlForDatabase(name: string): string {
  const url = new URL(databaseUrl!);
  url.pathname = `/${name}`;
  return url.toString();
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function createHistoricalMigrationFolder(state: "426d397" | "3d567ba"): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), `job-monitor-${state}-migrations-`));
  historicalMigrationsFolders.push(folder);
  await mkdir(join(folder, "meta"));

  const currentInitialSql = await readFile(
    join(currentMigrationsFolder, "0000_initial.sql"),
    "utf8",
  );
  const historicalInitialSql =
    state === "426d397" ? currentInitialSql.trimEnd() : currentInitialSql;
  expect(sha256(historicalInitialSql)).toBe(
    state === "426d397"
      ? "4ca65de01b6966859247dc5d3234a5ce2f9cba740c671c5cb20d85e4a38298c5"
      : "1ea581b7348bc7bc6535791627b40fc200f1f4bedb9cc25a3496c5029cc58920",
  );
  await writeFile(join(folder, "0000_initial.sql"), historicalInitialSql);

  if (state === "3d567ba") {
    const historicalNormalizationSql = await readFile(
      join(historical3d567baFixtureFolder, "0001_source_url_normalization.sql"),
      "utf8",
    );
    expect(sha256(historicalNormalizationSql)).toBe(
      "f62b8b3f2b4367dbccc0c5e0f85fef006d47d187bac04cc6b226b17697e01e0e",
    );
    await writeFile(join(folder, "0001_source_url_normalization.sql"), historicalNormalizationSql);
  }

  await writeFile(
    join(folder, "meta", "_journal.json"),
    `${JSON.stringify(
      state === "426d397" ? historicalJournal : historicalTwoEntryJournal,
      null,
      2,
    )}\n`,
  );

  return folder;
}

async function createHistoricalDatabase(): Promise<Database> {
  upgradeDatabaseName = `job_monitor_upgrade_${randomUUID().replaceAll("-", "")}`;
  adminDb = createDatabase(urlForDatabase("postgres"));
  await adminDb.$client.unsafe(`CREATE DATABASE "${upgradeDatabaseName}"`);

  const historicalMigrationsFolder = await createHistoricalMigrationFolder("426d397");
  upgradeDb = createDatabase(urlForDatabase(upgradeDatabaseName));
  await applyDatabaseMigrations(upgradeDb, historicalMigrationsFolder);
  return upgradeDb;
}

async function createCurrentFourEntryDatabase(): Promise<Database> {
  upgradeDatabaseName = `job_monitor_upgrade_${randomUUID().replaceAll("-", "")}`;
  adminDb = createDatabase(urlForDatabase("postgres"));
  await adminDb.$client.unsafe(`CREATE DATABASE "${upgradeDatabaseName}"`);

  const folder = await mkdtemp(join(tmpdir(), "job-monitor-four-entry-migrations-"));
  historicalMigrationsFolders.push(folder);
  await mkdir(join(folder, "meta"));
  for (const migration of [
    "0000_initial.sql",
    "0001_source_url_normalization.sql",
    "0002_source_url_compatibility_repair.sql",
    "0003_job_identity_applicable_keys.sql",
  ]) {
    await writeFile(
      join(folder, migration),
      await readFile(join(currentMigrationsFolder, migration), "utf8"),
    );
  }
  await writeFile(
    join(folder, "meta", "_journal.json"),
    `${JSON.stringify(historicalFourEntryJournal, null, 2)}\n`,
  );

  upgradeDb = createDatabase(urlForDatabase(upgradeDatabaseName));
  await applyDatabaseMigrations(upgradeDb, folder);
  return upgradeDb;
}

async function advanceToHistoricalTwoEntryState(db: Database): Promise<void> {
  const historicalMigrationsFolder = await createHistoricalMigrationFolder("3d567ba");
  await applyDatabaseMigrations(db, historicalMigrationsFolder);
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

  for (const historicalMigrationsFolder of historicalMigrationsFolders.splice(0)) {
    await rm(historicalMigrationsFolder, { recursive: true, force: true });
  }
});

describe("database migration upgrades", () => {
  it("upgrades the exact four-entry state with source expiry and notification snapshots", async () => {
    const db = await createCurrentFourEntryDatabase();
    const [company] = await db
      .insert(companies)
      .values({ name: "Identity migration", kind: "standard" })
      .returning();
    if (!company) throw new Error("identity migration company was not created");
    const [source] = await db
      .insert(sources)
      .values({
        companyId: company.id,
        name: "Identity migration jobs",
        url: "https://example.com/identity-migration",
        detectedAdapterType: "static-html",
        detectedRuntime: "vercel",
        adapterType: "static-html",
        runtime: "vercel",
      })
      .returning();
    if (!source) throw new Error("identity migration source was not created");
    await db.$client`
      insert into jobs (
        source_id, company_id, source_job_id, canonical_url, title, match_category, content_hash
      ) values (
        ${source.id}, ${company.id}, 'stable-a', 'https://jobs.example.com/shared',
        'Software Engineer', 'apply_now', 'stable-a-hash'
      )
    `;

    const [before] = await db.$client<
      {
        materialized_message_columns: number;
        migration_count: number;
        valid_through_columns: number;
      }[]
    >`
      select
        (select count(*)::integer from drizzle.__drizzle_migrations) as migration_count,
        (
          select count(*)::integer
          from information_schema.columns
          where table_schema = 'public'
            and table_name = 'notification_outbox'
            and column_name = 'materialized_message'
        ) as materialized_message_columns,
        (
          select count(*)::integer
          from information_schema.columns
          where table_schema = 'public'
            and table_name in ('jobs', 'job_versions')
            and column_name = 'source_valid_through'
        ) as valid_through_columns
    `;
    expect(before).toEqual({
      materialized_message_columns: 0,
      migration_count: 4,
      valid_through_columns: 0,
    });

    await applyDatabaseMigrations(db, currentMigrationsFolder);

    await db.insert(jobs).values({
      sourceId: source.id,
      companyId: company.id,
      sourceJobId: "stable-b",
      canonicalUrl: "https://jobs.example.com/shared",
      title: "Web Developer",
      matchCategory: "apply_now",
      contentHash: "stable-b-hash",
    });
    await db.insert(jobs).values({
      sourceId: source.id,
      companyId: company.id,
      sourceJobId: null,
      canonicalUrl: "https://jobs.example.com/shared",
      title: "Application Developer",
      matchCategory: "apply_now",
      contentHash: "fallback-hash",
    });
    await expect(
      db.insert(jobs).values({
        sourceId: source.id,
        companyId: company.id,
        sourceJobId: null,
        canonicalUrl: "https://jobs.example.com/shared",
        title: "Backend Developer",
        matchCategory: "apply_now",
        contentHash: "second-fallback-hash",
      }),
    ).rejects.toThrow();

    const [state] = await db.$client<
      {
        job_count: number;
        materialized_message_columns: number;
        migration_count: number;
        predicate: string;
        valid_through_columns: number;
      }[]
    >`
      select
        (select count(*)::integer from jobs) as job_count,
        (select count(*)::integer from drizzle.__drizzle_migrations) as migration_count,
        (
          select count(*)::integer
          from information_schema.columns
          where table_schema = 'public'
            and table_name = 'notification_outbox'
            and column_name = 'materialized_message'
            and is_nullable = 'YES'
            and data_type = 'jsonb'
        ) as materialized_message_columns,
        (
          select count(*)::integer
          from information_schema.columns
          where table_schema = 'public'
            and table_name in ('jobs', 'job_versions')
            and column_name = 'source_valid_through'
        ) as valid_through_columns,
        pg_get_expr(index.indpred, index.indrelid) as predicate
      from pg_index as index
      join pg_class as relation on relation.oid = index.indexrelid
      where relation.relname = 'jobs_source_canonical_url_uidx'
    `;
    expect(state?.job_count).toBe(3);
    expect(state?.materialized_message_columns).toBe(1);
    expect(state?.migration_count).toBe(6);
    expect(state?.valid_through_columns).toBe(2);
    expect(state?.predicate).toMatch(/source_job_id IS NULL/i);

    await applyDatabaseMigrations(db, currentMigrationsFolder);
    const [{ migration_count: reappliedMigrationCount }] = await db.$client<
      { migration_count: number }[]
    >`select count(*)::integer as migration_count from drizzle.__drizzle_migrations`;
    expect(reappliedMigrationCount).toBe(6);
  });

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
      migration_count: 6,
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
    expect(reappliedMigrationCount).toBe(6);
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

  it("repairs legacy rows after the exact 3d567ba two-entry migration state", async () => {
    const db = await createHistoricalDatabase();
    const historicalUrls = [
      {
        label: "raw whitespace",
        url: "https://example.com/two-entry/a b",
        upgradedUrl: "https://example.com/two-entry/a%20b",
      },
      {
        label: "malformed percent",
        url: "https://example.com/two-entry/100%remote",
        upgradedUrl: "https://example.com/two-entry/100%25remote",
      },
      {
        label: "query backslash",
        url: "https://example.com/two-entry/query?q=a\\b",
        upgradedUrl: "https://example.com/two-entry/query?q=a%5Cb",
      },
    ] as const;
    await insertHistoricalSources(db, historicalUrls);
    await advanceToHistoricalTwoEntryState(db);

    const [historicalState] = await db.$client<{ migration_count: number; urls: string[] }[]>`
      select
        (select count(*)::integer from drizzle.__drizzle_migrations) as migration_count,
        (select array_agg(url order by url) from sources) as urls
    `;
    expect(historicalState?.migration_count).toBe(2);
    expect(historicalState?.urls).toEqual(historicalUrls.map(({ url }) => url).sort());
    await expect(
      db.$client`select normalize_source_url('https://example.com/two-entry/a%20b')`,
    ).rejects.toThrow(/source URL is not canonicalizable/);

    await applyDatabaseMigrations(db, currentMigrationsFolder);

    const [upgradedState] = await db.$client<{ migration_count: number }[]>`
      select
        (select count(*)::integer from drizzle.__drizzle_migrations) as migration_count
    `;
    expect(upgradedState?.migration_count).toBe(6);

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
    expect(reappliedMigrationCount).toBe(6);
  });

  it("rolls back a 3d567ba repair collision without changing its journal, function, or rows", async () => {
    const db = await createHistoricalDatabase();
    const historicalUrls = [
      { label: "raw whitespace", url: "https://example.com/two-entry-collision/a b" },
      { label: "encoded whitespace", url: "https://example.com/two-entry-collision/a%20b" },
    ] as const;
    await insertHistoricalSources(db, historicalUrls);
    await advanceToHistoricalTwoEntryState(db);

    const [before] = await db.$client<TwoEntryCollisionState[]>`
      select
        pg_get_functiondef('normalize_source_url(text)'::regprocedure) as function_definition,
        exists(
          select 1
          from pg_constraint
          where conrelid = 'sources'::regclass
            and conname = 'sources_url_canonical'
        ) as legacy_constraint,
        (select count(*)::integer from drizzle.__drizzle_migrations) as migration_count,
        (
          select json_agg(row_to_json(source_row) order by source_row.name)
          from (select id, name, url from sources order by name) as source_row
        ) as rows
    `;
    expect(before).toMatchObject({ legacy_constraint: false, migration_count: 2 });

    await expect(applyDatabaseMigrations(db, currentMigrationsFolder)).rejects.toThrow(
      /source URL normalization collision/,
    );

    const [after] = await db.$client<TwoEntryCollisionState[]>`
      select
        pg_get_functiondef('normalize_source_url(text)'::regprocedure) as function_definition,
        exists(
          select 1
          from pg_constraint
          where conrelid = 'sources'::regclass
            and conname = 'sources_url_canonical'
        ) as legacy_constraint,
        (select count(*)::integer from drizzle.__drizzle_migrations) as migration_count,
        (
          select json_agg(row_to_json(source_row) order by source_row.name)
          from (select id, name, url from sources order by name) as source_row
        ) as rows
    `;
    expect(after).toEqual(before);
  });
});
