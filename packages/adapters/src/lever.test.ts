import { ScrapeResultSchema, type SourceConfig } from "@job-monitor/core";
import { describe, expect, it } from "vitest";
import emptyFixture from "./fixtures/lever-empty.json";
import fixture from "./fixtures/lever.json";
import { createLeverAdapter } from "./lever";
import type { SafeFetch } from "./safe-fetch";

const source: SourceConfig = {
  id: "7e3da840-af45-43fa-bd01-bf7f79cc241c",
  name: "Acme Lever",
  url: "https://jobs.lever.co/acme",
  adapterType: "lever",
  adapterConfig: { site: "acme" },
};

function jsonFetch(payload: unknown): { fetch: SafeFetch; urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    fetch: async (url) => {
      urls.push(url);
      return new Response(JSON.stringify(payload), {
        headers: { "content-type": "application/json" },
      });
    },
  };
}

describe("Lever adapter", () => {
  it("detects the exact Lever jobs host and extracts the site", async () => {
    const adapter = createLeverAdapter(async () => new Response());

    await expect(adapter.detect({ url: "https://jobs.lever.co/acme/lever-1001" })).resolves.toEqual(
      {
        adapterType: "lever",
        confidence: "high",
        adapterConfig: { site: "acme" },
      },
    );
    await expect(
      adapter.detect({ url: "https://jobs.lever.co.attacker.example/acme" }),
    ).resolves.toBeNull();
    await expect(adapter.detect({ url: "https://jobs.lever.co/" })).resolves.toBeNull();
  });

  it("maps locations, workplace type, list content, and structured compensation", async () => {
    const network = jsonFetch(fixture);
    const result = await createLeverAdapter(network.fetch).scrape(source);

    expect(network.urls).toEqual(["https://api.lever.co/v0/postings/acme?mode=json"]);
    expect(result).toMatchObject({
      sourceId: source.id,
      adapterVersion: "lever-v0",
      complete: true,
      emptyResultConfirmed: false,
      diagnostics: [],
      jobs: [
        {
          sourceJobId: "lever-1001",
          canonicalUrl: "https://jobs.lever.co/acme/lever-1001?lever-source=fixture",
          title: "Senior Web Engineer & Developer Experience",
          locations: [
            {
              label: "Salt Lake City, Utah",
              city: null,
              region: null,
              country: "US",
            },
            {
              label: "Remote - US",
              city: null,
              region: null,
              country: "US",
            },
          ],
          remoteStatus: "hybrid",
          compensation: {
            minimum: 140000,
            maximum: 180000,
            currency: "USD",
            interval: "year",
          },
          compensationText: "$140,000-$180,000 per year",
          sourcePostedAt: null,
          sourceUpdatedAt: null,
          sourceValidThrough: null,
        },
        {
          sourceJobId: "lever-1002",
          remoteStatus: "remote",
          compensation: null,
          compensationText: "Competitive salary based on location and experience",
        },
      ],
    });
    expect(result.jobs[0]?.descriptionHtml).toContain("<h2>Minimum requirements</h2>");
    expect(result.jobs[0]?.descriptionHtml).toContain("<li>TypeScript &amp; Node.js</li>");
    expect(result.jobs[0]?.descriptionText).toContain("Minimum requirements");
    expect(result.jobs[0]?.descriptionText).toContain("TypeScript & Node.js");
    expect(ScrapeResultSchema.safeParse(result).success).toBe(true);
  });

  it("confirms an authoritative valid empty postings array", async () => {
    const result = await createLeverAdapter(jsonFetch(emptyFixture).fetch).scrape(source);

    expect(result).toMatchObject({
      complete: true,
      emptyResultConfirmed: true,
      jobs: [],
      diagnostics: [],
    });
    expect(ScrapeResultSchema.safeParse(result).success).toBe(true);
  });

  it("does not silently skip a malformed posting", async () => {
    const result = await createLeverAdapter(
      jsonFetch([{ id: "lever-bad", hostedUrl: "https://jobs.lever.co/acme/lever-bad" }]).fetch,
    ).scrape(source);

    expect(result).toMatchObject({
      complete: false,
      emptyResultConfirmed: false,
      jobs: [],
      diagnostics: [{ category: "payload_invalid", retryable: false }],
    });
    expect(ScrapeResultSchema.safeParse(result).success).toBe(true);
  });

  it("rejects a changed object envelope instead of treating it as an empty board", async () => {
    const result = await createLeverAdapter(jsonFetch({ postings: [] }).fetch).scrape(source);

    expect(result).toMatchObject({
      complete: false,
      emptyResultConfirmed: false,
      jobs: [],
      diagnostics: [{ category: "payload_invalid", retryable: false }],
    });
    expect(ScrapeResultSchema.safeParse(result).success).toBe(true);
  });

  it("returns a payload diagnostic without fetching when site configuration is unavailable", async () => {
    let requested = false;
    const result = await createLeverAdapter(async () => {
      requested = true;
      return new Response(JSON.stringify(emptyFixture));
    }).scrape({
      ...source,
      url: "https://careers.example.com/jobs",
      adapterConfig: {},
    });

    expect(requested).toBe(false);
    expect(result).toMatchObject({
      complete: false,
      emptyResultConfirmed: false,
      diagnostics: [{ category: "payload_invalid", retryable: false }],
    });
    expect(ScrapeResultSchema.safeParse(result).success).toBe(true);
  });
});
