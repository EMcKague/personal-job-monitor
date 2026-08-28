import { describe, expect, it } from "vitest";
import {
  CompensationSchema,
  ScrapedJobSchema,
  ScrapeResultSchema,
  isTrustedScrapeResult,
} from "./contracts";

const scrapedJob = {
  sourceJobId: "opening-123",
  canonicalUrl: "https://careers.example.com/openings/123",
  title: "Software Engineer",
  locations: [],
  remoteStatus: "remote",
  compensation: null,
  compensationText: null,
  descriptionHtml: "<p>Build software.</p>",
  descriptionText: "Build software.",
  sourcePostedAt: null,
  sourceUpdatedAt: null,
  sourceValidThrough: null,
};

describe("shared scrape contracts", () => {
  it.each([
    [{ complete: true, emptyResultConfirmed: true, jobs: [], diagnostics: [] }, true],
    [
      {
        complete: true,
        emptyResultConfirmed: true,
        jobs: [],
        diagnostics: [
          {
            category: "qualification_parse_warning",
            message: "requirements uncertain",
            retryable: false,
          },
        ],
      },
      true,
    ],
    [
      {
        complete: true,
        emptyResultConfirmed: true,
        jobs: [],
        diagnostics: [
          { category: "pagination_incomplete", message: "page missing", retryable: false },
        ],
      },
      false,
    ],
    [{ complete: true, emptyResultConfirmed: false, jobs: [], diagnostics: [] }, false],
  ] as const)("centralizes trusted completeness for ingestion %#", (result, trusted) => {
    expect(isTrustedScrapeResult(result)).toBe(trusted);
  });

  it("rejects a canonical URL that is not HTTPS", () => {
    expect(() =>
      ScrapedJobSchema.parse({ ...scrapedJob, canonicalUrl: "http://example.com/job" }),
    ).toThrow();
  });

  it("rejects a blank title", () => {
    expect(() => ScrapedJobSchema.parse({ ...scrapedJob, title: "   " })).toThrow();
  });

  it("preserves a dedicated nullable source expiry timestamp", () => {
    const parsed = ScrapedJobSchema.parse({
      ...scrapedJob,
      sourceUpdatedAt: "2026-08-20T10:00:00.000Z",
      sourceValidThrough: "2026-09-20T23:59:59.000Z",
    });

    expect(parsed.sourceUpdatedAt).toBe("2026-08-20T10:00:00.000Z");
    expect(parsed.sourceValidThrough).toBe("2026-09-20T23:59:59.000Z");
  });

  it("rejects an inverted compensation range", () => {
    expect(() =>
      CompensationSchema.parse({
        minimum: 125_000,
        maximum: 100_000,
        currency: "USD",
        interval: "year",
      }),
    ).toThrow("compensation minimum must not exceed maximum");
  });

  it("rejects a scrape result with an invalid ISO timestamp", () => {
    expect(() =>
      ScrapeResultSchema.parse({
        sourceId: "e45a9fca-04ae-456d-8f31-75c1d07e278a",
        adapterVersion: "1.0.0",
        startedAt: "not-a-timestamp",
        finishedAt: "2026-08-26T12:00:00.000Z",
        complete: true,
        emptyResultConfirmed: false,
        jobs: [scrapedJob],
        diagnostics: [],
      }),
    ).toThrow();
  });
});
