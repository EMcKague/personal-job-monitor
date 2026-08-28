import type { DetectionResult } from "@job-monitor/adapters";
import {
  companies,
  createDatabase,
  sources,
  type Database,
  type SourceWithCompany,
} from "@job-monitor/db";
import type { ValidatedUrl } from "@job-monitor/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyMigrations, testDb, truncateAll } from "../../../../scripts/test-database";
import { createSourceFromUrlWithDependencies } from "./services/create-source";
import { runSeedCli } from "./seed-cli";
import { STARTER_SOURCES, seedStarterSources, type SeedSourceOutcome } from "./seed";

beforeAll(applyMigrations);
beforeEach(truncateAll);
afterAll(() => testDb.close());

function validated(value: string): ValidatedUrl {
  const url = new URL(value);
  return { url, hostname: url.hostname, addresses: ["8.8.8.8"] };
}

function detectionFor(companyName: string): DetectionResult {
  if (companyName === "Domo") {
    return {
      adapterType: "unsupported",
      runtime: "vercel",
      confidence: "high",
      adapterConfig: {},
      diagnostics: [
        {
          category: "captcha_detected",
          message: "Human verification is required.",
          retryable: false,
        },
      ],
    };
  }
  return {
    adapterType: "static-html",
    runtime: "vercel",
    confidence: "high",
    adapterConfig: {},
    diagnostics: [],
  };
}

function createForDatabase(db: Database) {
  return async (input: {
    companyName: string;
    companyKind: "standard" | "goal";
    sourceName: string;
    url: string;
  }): Promise<SourceWithCompany> =>
    createSourceFromUrlWithDependencies(input, {
      db,
      validateUrl: async (url) => validated(url),
      detect: async () => detectionFor(input.companyName),
    });
}

describe("starter source seed", () => {
  it("is deterministic, idempotent, and safe across concurrent invocations", async () => {
    const databaseUrl = process.env.TEST_DATABASE_URL;
    if (!databaseUrl) throw new Error("TEST_DATABASE_URL is required");
    const peer = createDatabase(databaseUrl);
    try {
      const [first, second] = await Promise.all([
        seedStarterSources({ createSourceFromUrl: createForDatabase(testDb) }),
        seedStarterSources({ createSourceFromUrl: createForDatabase(peer) }),
      ]);

      expect(first.map(({ company, kind, status }) => ({ company, kind, status }))).toEqual(
        STARTER_SOURCES.map(({ company, kind }) => ({ company, kind, status: "seeded" })),
      );
      expect(second.map(({ company, kind, status }) => ({ company, kind, status }))).toEqual(
        STARTER_SOURCES.map(({ company, kind }) => ({ company, kind, status: "seeded" })),
      );

      const companyRows = await testDb.select().from(companies);
      const sourceRows = await testDb.select().from(sources);
      expect(companyRows).toHaveLength(10);
      expect(sourceRows).toHaveLength(10);
      expect(
        companyRows
          .map(({ name, kind }) => ({ company: name, kind }))
          .sort((left, right) => left.company.localeCompare(right.company)),
      ).toEqual(
        STARTER_SOURCES.map(({ company, kind }) => ({ company, kind })).sort((left, right) =>
          left.company.localeCompare(right.company),
        ),
      );
      expect(
        sourceRows.find(({ url }) => url === "https://www.domo.com/company/careers"),
      ).toMatchObject({
        status: "unsupported",
        active: false,
        classificationDiagnostics: [
          { category: "captcha_detected", message: "Human verification is required." },
        ],
      });
    } finally {
      await peer.close();
    }
  });

  it("contains one source failure and continues later sources without exposing error internals", async () => {
    const createSourceFromUrl = vi.fn(createForDatabase(testDb));
    createSourceFromUrl.mockImplementation(async (input) => {
      if (input.companyName === "Domo") {
        throw new Error("TOP-SECRET upstream body and stack detail");
      }
      return createForDatabase(testDb)(input);
    });

    const outcomes = await seedStarterSources({ createSourceFromUrl });

    expect(outcomes).toHaveLength(10);
    expect(outcomes[3]).toEqual({
      company: "Domo",
      kind: "standard",
      status: "failed",
      diagnostic: "source_onboarding_failed",
    });
    expect(outcomes.at(-1)).toMatchObject({ company: "Google", status: "seeded" });
    expect(JSON.stringify(outcomes)).not.toContain("TOP-SECRET");
    expect(await testDb.select().from(companies)).toHaveLength(9);
    expect(await testDb.select().from(sources)).toHaveLength(9);
  });
});

describe("seed CLI", () => {
  const success: SeedSourceOutcome[] = [
    { company: "Adobe", kind: "standard", status: "seeded", adapterType: "static-html" },
    {
      company: "Domo",
      kind: "standard",
      status: "failed",
      diagnostic: "source_onboarding_failed",
    },
  ];

  it("reports sanitized per-source outcomes, treats contained failures as success, and closes", async () => {
    const close = vi.fn(async () => undefined);
    const output: string[] = [];
    const errors: string[] = [];

    const exitCode = await runSeedCli({
      createRuntime: () => ({ seed: async () => success, close }),
      log: (message) => output.push(message),
      logError: (message) => errors.push(message),
    });

    expect(exitCode).toBe(0);
    expect(close).toHaveBeenCalledOnce();
    expect(output).toEqual([
      "seeded Adobe (standard): static-html",
      "failed Domo (standard): source_onboarding_failed",
      "starter seed complete: 1 seeded, 1 failed",
    ]);
    expect(errors).toEqual([]);
  });

  it("closes after a fatal runtime failure and emits no unsafe error internals", async () => {
    const close = vi.fn(async () => undefined);
    const errors: string[] = [];

    const exitCode = await runSeedCli({
      createRuntime: () => ({
        seed: async () => {
          throw new Error("DATABASE_URL=postgresql://secret@private.example/db");
        },
        close,
      }),
      log: () => undefined,
      logError: (message) => errors.push(message),
    });

    expect(exitCode).toBe(1);
    expect(close).toHaveBeenCalledOnce();
    expect(errors).toEqual([
      "Starter seed failed before per-source processing completed. Check server configuration and database connectivity.",
    ]);
    expect(errors.join(" ")).not.toContain("secret");
  });
});
