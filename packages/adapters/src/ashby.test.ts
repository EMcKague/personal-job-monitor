import { ScrapeResultSchema, type SourceConfig } from "@job-monitor/core";
import { describe, expect, it } from "vitest";
import emptyFixture from "./fixtures/ashby-empty.json";
import fixture from "./fixtures/ashby.json";
import { createAshbyAdapter } from "./ashby";
import type { SafeFetch } from "./safe-fetch";

const source: SourceConfig = {
  id: "9c72d566-e261-4888-be0a-0f33f588b43a",
  name: "Acme Ashby",
  url: "https://jobs.ashbyhq.com/acme",
  adapterType: "ashby",
  adapterConfig: { board: "acme" },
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

describe("Ashby adapter", () => {
  it("detects the exact Ashby jobs host and extracts the board", async () => {
    const adapter = createAshbyAdapter(async () => new Response());

    await expect(
      adapter.detect({ url: "https://jobs.ashbyhq.com/acme/ashby-1001" }),
    ).resolves.toEqual({
      adapterType: "ashby",
      confidence: "high",
      adapterConfig: { board: "acme" },
    });
    await expect(
      adapter.detect({ url: "https://jobs.ashbyhq.com.attacker.example/acme" }),
    ).resolves.toBeNull();
    await expect(adapter.detect({ url: "https://jobs.ashbyhq.com/" })).resolves.toBeNull();
  });

  it("maps primary/secondary locations, apply links, and unambiguous salary components", async () => {
    const network = jsonFetch(fixture);
    const result = await createAshbyAdapter(network.fetch).scrape(source);

    expect(network.urls).toEqual([
      "https://api.ashbyhq.com/posting-api/job-board/acme?includeCompensation=true",
    ]);
    expect(result).toMatchObject({
      sourceId: source.id,
      adapterVersion: "ashby-v1",
      complete: true,
      emptyResultConfirmed: false,
      diagnostics: [],
      jobs: [
        {
          sourceJobId: "ashby-1001",
          canonicalUrl: "https://jobs.ashbyhq.com/acme/ashby-1001",
          title: "Senior Software Engineer & Infrastructure",
          locations: [
            {
              label: "Salt Lake City, Utah",
              city: "Salt Lake City",
              region: "Utah",
              country: "USA",
            },
            {
              label: "Remote - United States",
              city: null,
              region: null,
              country: "USA",
            },
          ],
          remoteStatus: "hybrid",
          compensation: {
            minimum: 150000,
            maximum: 190000,
            currency: "USD",
            interval: "year",
          },
          compensationText: "$150K-$190K",
          sourcePostedAt: "2026-08-24T21:15:00.000Z",
          sourceUpdatedAt: null,
          sourceValidThrough: null,
        },
        {
          sourceJobId: "architecture-lead-42",
          remoteStatus: "remote",
          compensation: null,
          compensationText: "$170K-$230K depending on zone",
        },
      ],
    });
    expect(result.jobs[0]?.descriptionHtml).toContain(
      '<a href="https://jobs.ashbyhq.com/acme/ashby-1001/application">Apply for this job</a>',
    );
    expect(ScrapeResultSchema.safeParse(result).success).toBe(true);
  });

  it("confirms an authoritative valid empty version-one jobs array", async () => {
    const result = await createAshbyAdapter(jsonFetch(emptyFixture).fetch).scrape(source);

    expect(result).toMatchObject({
      complete: true,
      emptyResultConfirmed: true,
      jobs: [],
      diagnostics: [],
    });
    expect(ScrapeResultSchema.safeParse(result).success).toBe(true);
  });

  it("does not claim completeness for an unknown API version", async () => {
    const result = await createAshbyAdapter(jsonFetch({ apiVersion: "2", jobs: [] }).fetch).scrape(
      source,
    );

    expect(result).toMatchObject({
      complete: false,
      emptyResultConfirmed: false,
      jobs: [],
      diagnostics: [{ category: "payload_invalid", retryable: false }],
    });
    expect(ScrapeResultSchema.safeParse(result).success).toBe(true);
  });

  it("returns a payload diagnostic without fetching when board configuration is unavailable", async () => {
    let requested = false;
    const result = await createAshbyAdapter(async () => {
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
