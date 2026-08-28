import type { DetectionResult } from "@job-monitor/adapters";
import type { ScrapeResult, ValidatedUrl } from "@job-monitor/core";
import { describe, expect, it, vi } from "vitest";
import {
  probeLiveSource,
  runLiveSmoke,
  type LiveSmokeCliDependencies,
  type LiveSmokeProbeDependencies,
  type LiveSmokeSummary,
} from "./live-smoke";

const sourceId = "00000000-0000-4000-8000-000000000001";

function validated(value: string): ValidatedUrl {
  const url = new URL(value);
  return { url, hostname: url.hostname, addresses: ["8.8.8.8"] };
}

const detection: DetectionResult = {
  adapterType: "static-html",
  runtime: "vercel",
  confidence: "high",
  adapterConfig: {},
  diagnostics: [],
};

const scrapeResult: ScrapeResult = {
  sourceId,
  adapterVersion: "static-html-v1",
  startedAt: "2026-08-27T12:00:00.000Z",
  finishedAt: "2026-08-27T12:00:01.000Z",
  complete: true,
  emptyResultConfirmed: false,
  jobs: [
    {
      sourceJobId: "secret-job-id",
      canonicalUrl: "https://careers.example.com/jobs/secret-job-id",
      title: "Secret Software Engineer title",
      locations: [],
      remoteStatus: "unknown",
      compensation: null,
      compensationText: null,
      descriptionHtml: "<p>PRIVATE DESCRIPTION</p>",
      descriptionText: "PRIVATE DESCRIPTION",
      sourcePostedAt: null,
      sourceUpdatedAt: null,
      sourceValidThrough: null,
    },
  ],
  diagnostics: [
    {
      category: "qualification_parse_warning",
      message: "PRIVATE DIAGNOSTIC DETAIL",
      retryable: false,
    },
  ],
};

function probeDependencies(
  overrides: Partial<LiveSmokeProbeDependencies> = {},
): LiveSmokeProbeDependencies {
  return {
    validateUrl: async (url) => validated(url),
    detect: async () => detection,
    scrape: async ({ sourceId }) => ({ ...scrapeResult, sourceId }),
    ...overrides,
  };
}

describe("read-only live smoke", () => {
  it("reads the source URL only from environment and rejects a missing value", async () => {
    let runtimes = 0;
    const output: string[] = [];
    const dependencies: LiveSmokeCliDependencies = {
      createRuntime: () => {
        runtimes += 1;
        return {
          probe: async () => ({
            trigger: "live_smoke",
            adapterType: "static-html",
            runtime: "vercel",
            completionState: "complete",
            jobCount: 0,
            diagnosticCategories: [],
          }),
          close: async () => undefined,
        };
      },
      log: (message) => output.push(message),
      logError: (message) => output.push(message),
    };

    expect(
      await runLiveSmoke({ SOURCE_URL: "https://sentinel.invalid/environment-only" }, dependencies),
    ).toBe(0);
    expect(await runLiveSmoke({}, dependencies)).toBe(1);
    expect(await runLiveSmoke({ SOURCE_URL: "   " }, dependencies)).toBe(1);
    expect(runtimes).toBe(1);
    expect(output.join("\n")).not.toContain("https://sentinel.invalid/environment-only");
  });

  it("validates with the public policy before detection and classifies denial safely", async () => {
    const detect = vi.fn(async () => detection);
    const scrape = vi.fn(async () => scrapeResult);

    const result = await probeLiveSource(
      "https://10.0.0.4/private",
      probeDependencies({
        validateUrl: async () => {
          throw new Error("non-public address TOP-SECRET");
        },
        detect,
        scrape,
      }),
    );

    expect(result).toEqual({
      trigger: "live_smoke",
      adapterType: "unclassified",
      runtime: "unclassified",
      completionState: "failed",
      jobCount: 0,
      diagnosticCategories: ["policy_disallowed"],
    });
    expect(detect).not.toHaveBeenCalled();
    expect(scrape).not.toHaveBeenCalled();
  });

  it("prints only aggregate classifications and diagnostic categories", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const close = vi.fn(async () => undefined);
    const sourceUrl = "https://sentinel.invalid/success?private=value";

    const exitCode = await runLiveSmoke(
      { SOURCE_URL: sourceUrl },
      {
        createRuntime: () => ({
          probe: (url) => probeLiveSource(url, probeDependencies()),
          close,
        }),
        log: (message) => stdout.push(message),
        logError: (message) => stderr.push(message),
      },
    );

    expect(exitCode).toBe(0);
    expect(close).toHaveBeenCalledOnce();
    expect(stdout).toHaveLength(1);
    expect(stderr).toEqual([]);
    expect(JSON.parse(stdout[0]!)).toEqual({
      trigger: "live_smoke",
      adapterType: "static-html",
      runtime: "vercel",
      completionState: "complete",
      jobCount: 1,
      diagnosticCategories: ["qualification_parse_warning"],
    });
    expect(`${stdout.join("\n")}\n${stderr.join("\n")}`).not.toContain(sourceUrl);
    expect(stdout[0]).not.toMatch(
      /careers\.example|secret-job-id|Secret Software|PRIVATE|sourceUrl|message|description/i,
    );
  });

  it("rejects a scrape result that does not belong to its generated source assignment", async () => {
    const result = await probeLiveSource(
      "https://careers.example.com/jobs",
      probeDependencies({ scrape: async () => scrapeResult }),
    );

    expect(result).toEqual({
      trigger: "live_smoke",
      adapterType: "static-html",
      runtime: "vercel",
      completionState: "incomplete",
      jobCount: 0,
      diagnosticCategories: ["payload_invalid"],
    });
  });

  it("closes runtime resources after a fatal probe and emits a fixed safe failure", async () => {
    const close = vi.fn(async () => undefined);
    const stdout: string[] = [];
    const stderr: string[] = [];
    const sourceUrl = "https://sentinel.invalid/failure?private=value";
    const unsafeSummary = { secret: "TOP-SECRET" } as unknown as LiveSmokeSummary;

    const exitCode = await runLiveSmoke(
      { SOURCE_URL: sourceUrl },
      {
        createRuntime: () => ({
          probe: async () => {
            void unsafeSummary;
            throw new Error("TOP-SECRET response body");
          },
          close,
        }),
        log: (message) => stdout.push(message),
        logError: (message) => stderr.push(message),
      },
    );

    expect(exitCode).toBe(1);
    expect(close).toHaveBeenCalledOnce();
    expect(stdout).toEqual([]);
    expect(stderr).toEqual([
      JSON.stringify({
        trigger: "live_smoke",
        adapterType: "unclassified",
        runtime: "unclassified",
        completionState: "failed",
        jobCount: 0,
        diagnosticCategories: ["unexpected_error"],
      }),
    ]);
    expect(`${stdout.join("\n")}\n${stderr.join("\n")}`).not.toMatch(
      /sentinel\.invalid|private=value|TOP-SECRET/,
    );
  });
});
