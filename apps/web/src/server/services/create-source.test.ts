import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DetectionResult } from "@job-monitor/adapters";
import {
  companies,
  createCompany,
  createDatabase,
  createSource,
  sources,
  type Database,
} from "@job-monitor/db";
import type { ValidatedUrl } from "@job-monitor/core";
import { applyMigrations, testDb, truncateAll } from "../../../../../scripts/test-database";
import {
  SourceOnboardingValidationError,
  createSourceFromUrlWithDependencies,
  type CreateSourceFromUrlInput,
  type SourceOnboardingDependencies,
} from "./create-source";
import { updateSourceFromUrlWithDependencies } from "./source-management";

beforeAll(applyMigrations);
beforeEach(truncateAll);
afterAll(() => testDb.close());

const supportedDetection: DetectionResult = {
  adapterType: "greenhouse",
  runtime: "vercel",
  confidence: "high",
  adapterConfig: { boardToken: "acme" },
  diagnostics: [],
};

function validated(value: string): ValidatedUrl {
  const url = new URL(value);
  return { url, hostname: url.hostname, addresses: ["8.8.8.8"] };
}

function input(overrides: Partial<CreateSourceFromUrlInput> = {}): CreateSourceFromUrlInput {
  return {
    companyName: "Acme",
    companyKind: "standard",
    sourceName: "Acme careers",
    url: "https://boards.greenhouse.io/acme",
    ...overrides,
  };
}

function dependencies(
  overrides: Partial<SourceOnboardingDependencies> = {},
): SourceOnboardingDependencies {
  return {
    db: testDb,
    validateUrl: async (url) => validated(url),
    detect: async () => supportedDetection,
    ...overrides,
  };
}

function createPeerDatabase(): Database {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is required");
  return createDatabase(url);
}

async function waitForSecondOnboardingState(
  observer: Database,
  sourceInsertReached: () => boolean,
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (sourceInsertReached()) return;
    const [row] = await observer.$client<{ blocked: number }[]>`
      select count(*)::int as blocked
      from pg_stat_activity
      where datname = current_database()
        and pid <> pg_backend_pid()
        and wait_event_type = 'Lock'
        and query like '%pg_advisory_xact_lock%'
    `;
    if ((row?.blocked ?? 0) > 0) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out waiting for concurrent source onboarding contention");
}

describe("createSourceFromUrlWithDependencies", () => {
  it.each([
    ["company name", { companyName: "   " }],
    ["source name", { sourceName: "" }],
    ["URL", { url: "  " }],
  ])("requires a non-empty %s before URL validation or detection", async (_label, patch) => {
    const validateUrl = vi.fn(async (url: string) => validated(url));
    const detect = vi.fn(async () => supportedDetection);

    await expect(
      createSourceFromUrlWithDependencies(input(patch), dependencies({ validateUrl, detect })),
    ).rejects.toBeInstanceOf(SourceOnboardingValidationError);
    expect(validateUrl).not.toHaveBeenCalled();
    expect(detect).not.toHaveBeenCalled();
  });

  it("rejects a private URL before detection", async () => {
    const order: string[] = [];
    const detect = vi.fn(async () => {
      order.push("detect");
      return supportedDetection;
    });

    await expect(
      createSourceFromUrlWithDependencies(
        input({ url: "https://10.0.0.4/jobs" }),
        dependencies({
          validateUrl: async () => {
            order.push("validate");
            throw new Error("non-public address");
          },
          detect,
        }),
      ),
    ).rejects.toThrow("non-public address");
    expect(order).toEqual(["validate"]);
    expect(detect).not.toHaveBeenCalled();
  });

  it("rolls company creation back when source persistence fails in the same transaction", async () => {
    const createSource = vi.fn<NonNullable<SourceOnboardingDependencies["createSource"]>>(
      async () => {
        throw new Error("source insert failed");
      },
    );

    await expect(
      createSourceFromUrlWithDependencies(input(), dependencies({ createSource })),
    ).rejects.toThrow("source insert failed");

    expect(await testDb.select().from(companies)).toEqual([]);
    expect(await testDb.select().from(sources)).toEqual([]);
  });

  it("preserves display casing while normalized company and URL identities prevent duplicates", async () => {
    const first = await createSourceFromUrlWithDependencies(
      input({
        companyName: "  Dream   Works ",
        companyKind: "goal",
        sourceName: "Dream Works Careers",
        url: "https://BOARDS.greenhouse.io/acme/",
      }),
      dependencies(),
    );
    const second = await createSourceFromUrlWithDependencies(
      input({
        companyName: "dream works",
        companyKind: "goal",
        sourceName: "Ignored duplicate",
        url: "https://boards.greenhouse.io/acme",
      }),
      dependencies(),
    );

    expect(second.id).toBe(first.id);
    expect(first.company).toMatchObject({ name: "Dream Works", kind: "goal" });
    expect(first.name).toBe("Dream Works Careers");
    expect(await testDb.select().from(companies)).toHaveLength(1);
    expect(await testDb.select().from(sources)).toHaveLength(1);
  });

  it.each([
    {
      label: "mixed-case URL starts first",
      first: {
        companyName: "First Owner",
        companyKind: "goal" as const,
        sourceName: "First careers",
        url: "https://JOBS.example.com/concurrent/",
      },
      second: {
        companyName: "Second Challenger",
        companyKind: "standard" as const,
        sourceName: "Second careers",
        url: "https://jobs.example.com/concurrent",
      },
    },
    {
      label: "canonical URL starts first",
      first: {
        companyName: "Second Challenger",
        companyKind: "standard" as const,
        sourceName: "Second careers",
        url: "https://jobs.example.com/concurrent",
      },
      second: {
        companyName: "First Owner",
        companyKind: "goal" as const,
        sourceName: "First careers",
        url: "https://JOBS.example.com/concurrent/",
      },
    },
  ])(
    "serializes two-connection canonical onboarding when $label without orphaning the loser",
    async ({ first, second }) => {
      const protectedCompany = await createCompany(testDb, {
        name: "Protected Referenced Company",
        kind: "standard",
      });
      const protectedSource = await createSource(testDb, {
        companyId: protectedCompany.id,
        name: "Protected source",
        url: "https://protected.example.com/jobs",
        adapterType: "static-html",
        runtime: "vercel",
      });
      const firstDb = createPeerDatabase();
      const secondDb = createPeerDatabase();
      let releaseFirstInsert: (() => void) | undefined;
      let markFirstInsertReached: (() => void) | undefined;
      const firstInsertReached = new Promise<void>((resolve) => {
        markFirstInsertReached = resolve;
      });
      const firstInsertGate = new Promise<void>((resolve) => {
        releaseFirstInsert = resolve;
      });
      let secondInsertReached = false;

      try {
        const firstRunning = createSourceFromUrlWithDependencies(
          first,
          dependencies({
            db: firstDb,
            createSource: async (db, sourceInput) => {
              markFirstInsertReached?.();
              await firstInsertGate;
              return createSource(db, sourceInput);
            },
          }),
        );
        await firstInsertReached;

        const secondRunning = createSourceFromUrlWithDependencies(
          second,
          dependencies({
            db: secondDb,
            createSource: async (db, sourceInput) => {
              secondInsertReached = true;
              return createSource(db, sourceInput);
            },
          }),
        );
        await waitForSecondOnboardingState(testDb, () => secondInsertReached);
        releaseFirstInsert?.();

        const [firstResult, secondResult] = await Promise.all([firstRunning, secondRunning]);
        const replay = await createSourceFromUrlWithDependencies(
          {
            companyName: "Replay Must Not Persist",
            companyKind: "standard",
            sourceName: "Replay Must Not Persist",
            url: second.url,
          },
          dependencies(),
        );
        const storedCompanies = await testDb.select().from(companies);
        const storedSources = await testDb.select().from(sources);

        expect(firstResult).toMatchObject({
          id: secondResult.id,
          name: first.sourceName,
          companyId: firstResult.company.id,
          company: { name: first.companyName, kind: first.companyKind },
        });
        expect(secondResult.companyId).toBe(firstResult.companyId);
        expect(replay.id).toBe(firstResult.id);
        expect(replay.companyId).toBe(firstResult.companyId);
        expect(storedCompanies.map(({ name }) => name).sort()).toEqual(
          ["Protected Referenced Company", first.companyName].sort(),
        );
        expect(storedSources).toHaveLength(2);
        expect(storedSources.find(({ id }) => id === protectedSource.id)?.companyId).toBe(
          protectedCompany.id,
        );
        expect(storedSources.find(({ id }) => id === firstResult.id)).toMatchObject({
          companyId: firstResult.companyId,
          name: first.sourceName,
          url: "https://jobs.example.com/concurrent",
        });
      } finally {
        releaseFirstInsert?.();
        await Promise.all([firstDb.close(), secondDb.close()]);
      }
    },
  );

  it("serializes onboarding against a concurrent edit into the same canonical URL", async () => {
    const existingCompany = await createCompany(testDb, {
      name: "Existing edit company",
      kind: "standard",
    });
    const existingSource = await createSource(testDb, {
      companyId: existingCompany.id,
      name: "Existing edit source",
      url: "https://existing.example.com/jobs",
      adapterType: "static-html",
      runtime: "vercel",
    });
    const targetUrl = "https://target.example.com/jobs";
    const onboardingDb = createPeerDatabase();
    const editingDb = createPeerDatabase();
    let releaseOnboardingInsert: (() => void) | undefined;
    let markOnboardingInsertReached: (() => void) | undefined;
    const onboardingInsertReached = new Promise<void>((resolve) => {
      markOnboardingInsertReached = resolve;
    });
    const onboardingInsertGate = new Promise<void>((resolve) => {
      releaseOnboardingInsert = resolve;
    });
    let editingSettled = false;

    try {
      const onboarding = createSourceFromUrlWithDependencies(
        input({
          companyName: "Onboarding winner",
          sourceName: "Onboarding winner careers",
          url: targetUrl,
        }),
        dependencies({
          db: onboardingDb,
          createSource: async (db, sourceInput) => {
            markOnboardingInsertReached?.();
            await onboardingInsertGate;
            return createSource(db, sourceInput);
          },
        }),
      );
      await onboardingInsertReached;

      const editing = updateSourceFromUrlWithDependencies(
        {
          sourceId: existingSource.id,
          companyName: "Edited company must roll back",
          companyKind: "goal",
          sourceName: "Edited source must roll back",
          url: targetUrl,
        },
        {
          db: editingDb,
          validateUrl: async (url) => validated(url),
          detect: async () => supportedDetection,
        },
      ).finally(() => {
        editingSettled = true;
      });
      await waitForSecondOnboardingState(testDb, () => editingSettled);
      releaseOnboardingInsert?.();

      const created = await onboarding;
      await expect(editing).rejects.toBeDefined();
      expect(created).toMatchObject({
        name: "Onboarding winner careers",
        url: targetUrl,
        company: { name: "Onboarding winner", kind: "standard" },
      });
      expect(await testDb.select().from(companies)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: existingCompany.id, name: "Existing edit company" }),
          expect.objectContaining({ id: created.companyId, name: "Onboarding winner" }),
        ]),
      );
      expect(await testDb.select().from(companies)).toHaveLength(2);
      expect(await testDb.select().from(sources)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: existingSource.id,
            companyId: existingCompany.id,
            url: "https://existing.example.com/jobs",
          }),
          expect.objectContaining({
            id: created.id,
            companyId: created.companyId,
            url: targetUrl,
          }),
        ]),
      );
      expect(await testDb.select().from(sources)).toHaveLength(2);
    } finally {
      releaseOnboardingInsert?.();
      await Promise.all([onboardingDb.close(), editingDb.close()]);
    }
  });

  it("stores detected and effective classification separately for an unsupported source", async () => {
    const diagnostics = [
      {
        category: "captcha_detected" as const,
        message: "Human verification is required.",
        retryable: false,
      },
    ];
    const detection: DetectionResult = {
      adapterType: "unsupported",
      runtime: "vercel",
      confidence: "high",
      adapterConfig: {},
      diagnostics,
    };

    const created = await createSourceFromUrlWithDependencies(
      input({ url: "https://careers.example.com/jobs" }),
      dependencies({ detect: async () => detection }),
    );

    expect(created).toMatchObject({
      detectedAdapterType: "unsupported",
      detectedRuntime: "vercel",
      adapterType: "unsupported",
      runtime: "vercel",
      adapterConfig: {},
      classificationDiagnostics: diagnostics,
      adapterOverrideType: null,
      runtimeOverride: null,
      status: "unsupported",
      active: false,
    });
  });

  it("persists the detected runtime, adapter configuration, and active healthy status", async () => {
    const created = await createSourceFromUrlWithDependencies(input(), dependencies());

    expect(created).toMatchObject({
      detectedAdapterType: "greenhouse",
      detectedRuntime: "vercel",
      adapterType: "greenhouse",
      runtime: "vercel",
      adapterConfig: { boardToken: "acme" },
      classificationDiagnostics: [],
      status: "healthy",
      active: true,
    });
  });
});
