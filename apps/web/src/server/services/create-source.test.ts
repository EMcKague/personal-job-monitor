import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DetectionResult } from "@job-monitor/adapters";
import { companies, sources } from "@job-monitor/db";
import type { ValidatedUrl } from "@job-monitor/core";
import { applyMigrations, testDb, truncateAll } from "../../../../../scripts/test-database";
import {
  SourceOnboardingValidationError,
  createSourceFromUrlWithDependencies,
  type CreateSourceFromUrlInput,
  type SourceOnboardingDependencies,
} from "./create-source";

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
