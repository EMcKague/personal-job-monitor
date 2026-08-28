import { ScrapeResultSchema, type SourceConfig } from "@job-monitor/core";
import { describe, expect, it } from "vitest";
import emptyFixture from "./fixtures/greenhouse-empty.json";
import fixture from "./fixtures/greenhouse.json";
import { createGreenhouseAdapter } from "./greenhouse";
import type { SafeFetch } from "./safe-fetch";

const source: SourceConfig = {
  id: "5e05c12f-811a-4a4e-8809-9bbfc4e591ed",
  name: "Acme Greenhouse",
  url: "https://job-boards.greenhouse.io/acme",
  adapterType: "greenhouse",
  adapterConfig: { boardToken: "acme" },
};

function jsonFetch(payload: unknown, status = 200): { fetch: SafeFetch; urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    fetch: async (url) => {
      urls.push(url);
      return new Response(JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
  };
}

describe("Greenhouse adapter", () => {
  it("detects only the two supported Greenhouse board hosts and extracts the board token", async () => {
    const adapter = createGreenhouseAdapter(async () => new Response());

    await expect(
      adapter.detect({ url: "https://boards.greenhouse.io/acme/jobs/1001" }),
    ).resolves.toEqual({
      adapterType: "greenhouse",
      confidence: "high",
      adapterConfig: { boardToken: "acme" },
    });
    await expect(
      adapter.detect({ url: "https://job-boards.greenhouse.io/new-co" }),
    ).resolves.toEqual({
      adapterType: "greenhouse",
      confidence: "high",
      adapterConfig: { boardToken: "new-co" },
    });
    await expect(
      adapter.detect({ url: "https://boards.greenhouse.io.attacker.example/acme" }),
    ).resolves.toBeNull();
    await expect(
      adapter.detect({ url: "https://user@boards.greenhouse.io/acme" }),
    ).resolves.toBeNull();
    await expect(adapter.detect({ url: "https://boards.greenhouse.io/" })).resolves.toBeNull();
  });

  it("maps a complete public API fixture and decodes HTML entities exactly once", async () => {
    const network = jsonFetch(fixture);
    const result = await createGreenhouseAdapter(network.fetch).scrape(source);

    expect(network.urls).toEqual([
      "https://boards-api.greenhouse.io/v1/boards/acme/jobs?content=true",
    ]);
    expect(result).toMatchObject({
      sourceId: source.id,
      adapterVersion: "greenhouse-v1",
      complete: true,
      emptyResultConfirmed: false,
      diagnostics: [],
      jobs: [
        {
          sourceJobId: "1001",
          canonicalUrl: "https://job-boards.greenhouse.io/acme/jobs/1001?gh_src=fixture",
          title: "Senior Software Engineer & Platform",
          locations: [
            {
              label: "Remote & Salt Lake City, Utah",
              city: null,
              region: null,
              country: null,
            },
          ],
          remoteStatus: "remote",
          compensation: null,
          compensationText: null,
          descriptionHtml:
            "<h2>Minimum Qualifications</h2><ul><li>TypeScript &amp; Node.js</li></ul><h2>Nice to Haves</h2><ul><li>Postgres</li></ul>",
          sourcePostedAt: null,
          sourceUpdatedAt: "2026-08-25T23:30:00.000Z",
          sourceValidThrough: null,
        },
      ],
    });
    expect(ScrapeResultSchema.safeParse(result).success).toBe(true);
  });

  it("forwards caller cancellation into a hanging ATS request", async () => {
    let requestSignal: AbortSignal | undefined;
    let releaseRequest: (() => void) | undefined;
    const blockedFetch: SafeFetch = async (_url, init) =>
      await new Promise<Response>((resolve, reject) => {
        requestSignal = init?.signal ?? undefined;
        const abort = () =>
          reject(requestSignal?.reason ?? new DOMException("aborted", "AbortError"));
        requestSignal?.addEventListener("abort", abort, { once: true });
        releaseRequest = () => {
          requestSignal?.removeEventListener("abort", abort);
          resolve(new Response(JSON.stringify(emptyFixture)));
        };
      });
    const controller = new AbortController();
    const adapter = createGreenhouseAdapter(blockedFetch);
    const scrape = adapter.scrape as unknown as (
      input: SourceConfig,
      context: { signal: AbortSignal },
    ) => Promise<ReturnType<typeof ScrapeResultSchema.parse>>;

    const running = scrape(source, { signal: controller.signal });
    await Promise.resolve();
    controller.abort(new DOMException("scan deadline reached", "AbortError"));
    await Promise.resolve();
    const propagatedBeforeRelease = requestSignal?.aborted ?? false;
    releaseRequest?.();
    const result = await running;

    expect(propagatedBeforeRelease).toBe(true);
    expect(result).toMatchObject({
      complete: false,
      emptyResultConfirmed: false,
      jobs: [],
    });
  });

  it("confirms an authoritative valid empty jobs array", async () => {
    const result = await createGreenhouseAdapter(jsonFetch(emptyFixture).fetch).scrape(source);

    expect(result).toMatchObject({
      complete: true,
      emptyResultConfirmed: true,
      jobs: [],
      diagnostics: [],
    });
    expect(ScrapeResultSchema.safeParse(result).success).toBe(true);
  });

  it("does not claim completeness for a malformed API shape", async () => {
    const result = await createGreenhouseAdapter(jsonFetch({ jobs: "not-an-array" }).fetch).scrape(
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

  it("does not confirm an empty board when Greenhouse's total says jobs are missing", async () => {
    const result = await createGreenhouseAdapter(
      jsonFetch({ jobs: [], meta: { total: 1 } }).fetch,
    ).scrape(source);

    expect(result).toMatchObject({
      complete: false,
      emptyResultConfirmed: false,
      jobs: [],
      diagnostics: [{ category: "payload_invalid", retryable: false }],
    });
    expect(ScrapeResultSchema.safeParse(result).success).toBe(true);
  });

  it("reports a safe retryable HTTP diagnostic without exposing a response body", async () => {
    const rawSecret = "TOP-SECRET-RESPONSE-BODY";
    const result = await createGreenhouseAdapter(
      async () => new Response(rawSecret, { status: 503 }),
    ).scrape(source);

    expect(result).toMatchObject({
      complete: false,
      emptyResultConfirmed: false,
      jobs: [],
      diagnostics: [{ category: "http_error", retryable: true }],
    });
    expect(JSON.stringify(result.diagnostics)).not.toContain(rawSecret);
    expect(ScrapeResultSchema.safeParse(result).success).toBe(true);
  });

  it("returns a payload diagnostic without fetching when board configuration is unavailable", async () => {
    let requested = false;
    const result = await createGreenhouseAdapter(async () => {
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
