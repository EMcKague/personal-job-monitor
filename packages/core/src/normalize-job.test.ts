import { describe, expect, it } from "vitest";
import type { ScrapedJob } from "./contracts";
import {
  normalizeCanonicalJobUrl,
  normalizeScrapedJob,
  sanitizeDescriptionHtml,
} from "./normalize-job";

const scrapedJob: ScrapedJob = {
  sourceJobId: "job-9",
  canonicalUrl:
    "https://careers.example.com/jobs/9?job_id=9&utm_source=board&gh_src=abc&lever-source=feed",
  title: "  Software   Engineer ",
  locations: [{ label: " Remote ", city: null, region: null, country: " US " }],
  remoteStatus: "remote",
  compensation: { minimum: 120_000, maximum: 150_000, currency: "USD", interval: "year" },
  compensationText: "$120,000 - $150,000 annually",
  descriptionHtml: `
    <div onclick="alert('no')"><p> Build <strong>useful</strong> software. </p></div>
    <script>alert("no")</script><a href="http://unsafe.example.com" onmouseover="bad()">Unsafe link</a>
    <a href="/relative">Relative link</a>
    <a href="https://example.com/apply" onclick="bad()"> Apply now </a>
    <h2>Minimum Qualifications</h2><ul><li>TypeScript</li></ul>
    <h2>Preferred Qualifications</h2><ul><li>Postgres</li></ul>
  `,
  descriptionText: "untrusted source text",
  sourcePostedAt: null,
  sourceUpdatedAt: null,
  sourceValidThrough: "2026-09-20T23:59:59.000Z",
};

describe("normalizeScrapedJob", () => {
  it("exposes the exact persisted-description sanitizer for safe read boundaries", () => {
    expect(
      sanitizeDescriptionHtml(`
        <div style="color:red" onclick="steal()"><p>Safe <strong>content</strong>.</p></div>
        <script>steal()</script><img src=x onerror="steal()">
        <a href="javascript:steal()">Bad</a><a href="http://unsafe.example.com">HTTP</a>
        <a href="https://safe.example.com" rel="opener" target="_blank">HTTPS</a>
      `),
    ).toBe(
      '<p>Safe <strong>content</strong>.</p><a>Bad</a><a>HTTP</a><a href="https://safe.example.com">HTTPS</a>',
    );
  });

  it("exports the canonical job identity normalization used by ingestion", () => {
    expect(
      normalizeCanonicalJobUrl(
        "https://careers.example.com/jobs/shared?utm_source=feed&z=2&a=1&gh_src=board",
      ),
    ).toBe("https://careers.example.com/jobs/shared?a=1&z=2");
  });

  it("sanitizes HTML, stabilizes whitespace, and normalizes canonical structured fields", () => {
    const normalized = normalizeScrapedJob(scrapedJob);

    expect(normalized).toMatchObject({
      canonicalUrl: "https://careers.example.com/jobs/9?job_id=9",
      title: "Software Engineer",
      locations: [{ label: "Remote", city: null, region: null, country: "US" }],
      compensation: { minimum: 120_000, maximum: 150_000, currency: "USD", interval: "year" },
      compensationText: "$120,000 - $150,000 annually",
      descriptionText:
        "Build useful software. Unsafe link Relative link Apply now Minimum Qualifications TypeScript Preferred Qualifications Postgres",
      minimumRequirements: ["TypeScript"],
      preferredQualifications: ["Postgres"],
      qualificationConfidence: "high",
      sourceValidThrough: "2026-09-20T23:59:59.000Z",
    });
    expect(normalized.descriptionHtml).toBe(
      '<p>Build <strong>useful</strong> software.</p><a>Unsafe link</a><a>Relative link</a><a href="https://example.com/apply">Apply now</a><h2>Minimum Qualifications</h2><ul><li>TypeScript</li></ul><h2>Preferred Qualifications</h2><ul><li>Postgres</li></ul>',
    );
    expect(normalized.descriptionHtml).not.toMatch(
      /<script|onclick|onmouseover|<div|href="http:\/\//i,
    );
  });

  it("produces the same SHA-256 hash for identical normalized content", () => {
    const first = normalizeScrapedJob(scrapedJob);
    const second = normalizeScrapedJob({
      ...scrapedJob,
      title: "Software Engineer",
      canonicalUrl: "https://careers.example.com/jobs/9?gh_src=other&job_id=9&utm_medium=email",
      sourceValidThrough: "2026-10-01T23:59:59.000Z",
    });

    expect(first.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(second.contentHash).toBe(first.contentHash);
  });

  it("does not infer structured compensation from ambiguous source prose", () => {
    const normalized = normalizeScrapedJob({
      ...scrapedJob,
      compensation: null,
      compensationText: "$120K to $150K depending on experience",
    });

    expect(normalized.compensation).toBeNull();
    expect(normalized.compensationText).toBe("$120K to $150K depending on experience");
  });

  it("rejects an inverted structured compensation range", () => {
    expect(() =>
      normalizeScrapedJob({
        ...scrapedJob,
        compensation: { minimum: 150_000, maximum: 120_000, currency: "USD", interval: "year" },
      }),
    ).toThrow("compensation minimum must not exceed maximum");
  });
});
