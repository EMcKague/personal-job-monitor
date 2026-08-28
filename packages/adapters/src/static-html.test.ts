import { ScrapeResultSchema, type SourceConfig } from "@job-monitor/core";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { SafeFetch } from "./safe-fetch";
import { createStaticHtmlAdapter, parseStaticHtml } from "./static-html";

const source: SourceConfig = {
  id: "05a6a96d-3580-4eb5-9acc-20217705999a",
  name: "Acme careers",
  url: "https://careers.example.com/jobs",
  adapterType: "static-html",
  adapterConfig: {},
};

async function fixture(name: string): Promise<string> {
  return readFile(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf8");
}

function response(html: string, url: string, status = 200): Response {
  const value = new Response(html, { status, headers: { "content-type": "text/html" } });
  Object.defineProperty(value, "url", { value: url });
  return value;
}

function memoryFetch(pages: Record<string, string | Response | Error>): {
  fetch: SafeFetch;
  urls: string[];
} {
  const urls: string[] = [];
  return {
    urls,
    fetch: async (url) => {
      urls.push(url);
      const page = pages[url];
      if (page instanceof Error) throw page;
      if (page instanceof Response) return page;
      if (page === undefined) throw new Error("unexpected fixture URL");
      return response(page, url);
    },
  };
}

const selectors = {
  itemSelector: ".opening",
  titleSelector: ".title",
  urlSelector: "a.apply",
  locationSelector: ".location",
  descriptionSelector: ".description",
  nextPageSelector: "a.next",
};

describe("static HTML parser", () => {
  it("extracts JSON-LD objects, arrays, graphs, identifier variants, locations, remote evidence, salary, and dates", async () => {
    const parsed = parseStaticHtml({
      html: await fixture("json-ld-board.html"),
      baseUrl: source.url,
    });

    expect(parsed).toMatchObject({
      authoritative: true,
      malformed: false,
      jobs: [
        {
          sourceJobId: "job-123",
          canonicalUrl: "https://careers.example.com/jobs/job-123",
          title: "Software Engineer II",
          locations: [
            {
              label: "Salt Lake City, UT, US",
              city: "Salt Lake City",
              region: "UT",
              country: "US",
            },
          ],
          remoteStatus: "remote",
          compensation: { minimum: 120000, maximum: 160000, currency: "USD", interval: "year" },
          compensationText: null,
          sourcePostedAt: "2026-08-20T00:00:00.000Z",
          sourceUpdatedAt: null,
          sourceValidThrough: "2026-09-20T23:59:59.000Z",
        },
        {
          sourceJobId: "job-124",
          title: "Web Developer",
          locations: [{ label: "Lehi, Utah", city: "Lehi", region: "UT", country: "US" }],
        },
      ],
    });
  });

  it("prefers valid JSON-LD over configured selectors and deduplicates by stable ID", () => {
    const html = `<script type="application/ld+json">[
      {"@type":"JobPosting","identifier":"same","title":"Canonical title","url":"/one"},
      {"@type":"JobPosting","identifier":{"value":"same"},"title":"Duplicate","url":"/two"}
    ]</script><article class="opening"><h2 class="title">Selector title</h2><a class="apply" href="/three">View</a></article>`;

    const parsed = parseStaticHtml({ html, baseUrl: source.url, config: selectors });

    expect(parsed.jobs).toHaveLength(1);
    expect(parsed.jobs[0]).toMatchObject({ title: "Canonical title", sourceJobId: "same" });
  });

  it("does not turn PropertyValue labels into a stable source job ID", () => {
    const html = `<script type="application/ld+json">{
      "@type":"JobPosting",
      "identifier":{"name":"Job ID","propertyID":"Acme requisition"},
      "title":"Software Engineer",
      "url":"/jobs/unlabeled"
    }</script>`;

    expect(parseStaticHtml({ html, baseUrl: source.url }).jobs[0]?.sourceJobId).toBeNull();
  });

  it("deduplicates fallback and stable identities by URL while preserving distinct stable IDs", () => {
    const posting = (identifier: string | null, title: string) =>
      `{"@type":"JobPosting",${identifier === null ? "" : `"identifier":"${identifier}",`}"title":"${title}","url":"/jobs/shared"}`;

    const fallbackFirst = parseStaticHtml({
      html: `<script type="application/ld+json">[${posting(null, "Fallback")},${posting("stable", "Stable")}]</script>`,
      baseUrl: source.url,
    });
    const stableFirst = parseStaticHtml({
      html: `<script type="application/ld+json">[${posting("stable", "Stable")},${posting(null, "Fallback")}]</script>`,
      baseUrl: source.url,
    });
    const distinctStable = parseStaticHtml({
      html: `<script type="application/ld+json">[${posting("stable-a", "Stable A")},${posting("stable-b", "Stable B")}]</script>`,
      baseUrl: source.url,
    });

    expect(fallbackFirst.jobs.map(({ sourceJobId }) => sourceJobId)).toEqual(["stable"]);
    expect(stableFirst.jobs.map(({ sourceJobId }) => sourceJobId)).toEqual(["stable"]);
    expect(distinctStable.jobs.map(({ sourceJobId }) => sourceJobId)).toEqual([
      "stable-a",
      "stable-b",
    ]);
  });

  it("deduplicates tracking variants with the core canonical identity rules", () => {
    const posting = (identifier: string | null, url: string) =>
      `{"@type":"JobPosting",${identifier === null ? "" : `"identifier":"${identifier}",`}"title":"Engineer","url":"${url}"}`;
    const parse = (rows: string[]) =>
      parseStaticHtml({
        html: `<script type="application/ld+json">[${rows.join(",")}]</script>`,
        baseUrl: source.url,
      }).jobs;

    for (const rows of [
      [posting("stable", "/jobs/shared"), posting(null, "/jobs/shared?utm_source=feed")],
      [posting(null, "/jobs/shared?utm_source=feed"), posting("stable", "/jobs/shared")],
    ]) {
      expect(parse(rows).map(({ sourceJobId }) => sourceJobId)).toEqual(["stable"]);
    }
    expect(
      parse([
        posting("stable-a", "/jobs/shared?utm_source=one"),
        posting("stable-b", "/jobs/shared?utm_source=two"),
      ]).map(({ sourceJobId }) => sourceJobId),
    ).toEqual(["stable-a", "stable-b"]);
    expect(
      parse([
        posting(null, "/jobs/shared?utm_source=one"),
        posting(null, "/jobs/shared?utm_source=two"),
      ]),
    ).toHaveLength(1);
  });

  it("matches only complete structured compensation interval units", () => {
    const units = [
      ["daylight", null],
      ["weekend", null],
      ["yearbook", null],
      ["HOUR", "hour"],
      ["daily", "day"],
      ["1 WEEK", "week"],
      ["MONTHLY", "month"],
      ["ANNUALLY", "year"],
    ] as const;
    const html = `<script type="application/ld+json">[${units
      .map(
        ([unit], index) =>
          `{"@type":"JobPosting","identifier":"unit-${index}","title":"Engineer ${index}","url":"/jobs/unit-${index}","baseSalary":{"currency":"USD","value":{"value":100,"unitText":"${unit}"}}}`,
      )
      .join(",")}]</script>`;

    expect(
      parseStaticHtml({ html, baseUrl: source.url }).jobs.map(
        ({ compensation: value }) => value?.interval ?? null,
      ),
    ).toEqual(units.map(([, expected]) => expected));
  });

  it("keeps valid jobs but fails closed when another JSON-LD entry is malformed", () => {
    const html = `<script type="application/ld+json">[
      {"@type":"JobPosting","identifier":"ok","title":"Valid Engineer","url":"/ok"},
      {"@type":"JobPosting","identifier":"bad","url":"/bad"}
    ]</script>`;

    const parsed = parseStaticHtml({ html, baseUrl: source.url });

    expect(parsed.jobs).toHaveLength(1);
    expect(parsed.malformed).toBe(true);
    expect(parsed.authoritative).toBe(false);
  });

  it("maps selector cards defensively and resolves relative URLs against the final page URL", async () => {
    const parsed = parseStaticHtml({
      html: await fixture("selector-board.html"),
      baseUrl: "https://careers.example.com/departments/engineering",
      config: selectors,
    });

    expect(parsed.jobs).toMatchObject([
      {
        sourceJobId: null,
        canonicalUrl: "https://careers.example.com/positions/backend-7",
        title: "Backend Developer",
        locations: [{ label: "Provo, UT" }],
        remoteStatus: "unknown",
        descriptionText: "Build reliable services.",
      },
      {
        canonicalUrl: "https://careers.example.com/positions/frontend-8",
        title: "Frontend Engineer",
        remoteStatus: "remote",
        descriptionHtml: "",
      },
    ]);
    expect(parsed.nextPageUrl).toBe("https://careers.example.com/jobs?page=2");
  });

  it("rejects missing or empty required selector configuration without reading arbitrary markup", () => {
    for (const config of [
      { itemSelector: ".job", titleSelector: ".title", urlSelector: "" },
      { itemSelector: ".job", titleSelector: "", urlSelector: "a" },
      { itemSelector: "", titleSelector: ".title", urlSelector: "a" },
      { itemSelector: ".job", titleSelector: "[", urlSelector: "a" },
    ]) {
      expect(() =>
        parseStaticHtml({ html: "<p>secret page</p>", baseUrl: source.url, config }),
      ).toThrow("invalid static HTML selector configuration");
    }
  });

  it("distinguishes explicit empty-board evidence from an ambiguous empty page and a JS shell", async () => {
    const confirmed = parseStaticHtml({
      html: "<main><h1>Current openings</h1><p>There are no open positions at this time.</p></main>",
      baseUrl: source.url,
      config: { itemSelector: ".opening", titleSelector: ".title", urlSelector: "a" },
    });
    const ambiguous = parseStaticHtml({
      html: "<main><h1>Careers</h1></main>",
      baseUrl: source.url,
      config: { itemSelector: ".opening", titleSelector: ".title", urlSelector: "a" },
    });
    const shell = parseStaticHtml({
      html: await fixture("javascript-shell.html"),
      baseUrl: source.url,
    });

    expect(confirmed).toMatchObject({ jobs: [], authoritative: true, emptyConfirmed: true });
    expect(ambiguous).toMatchObject({ jobs: [], authoritative: false, emptyConfirmed: false });
    expect(shell).toMatchObject({ jobs: [], authoritative: false, emptyConfirmed: false });
  });
});

describe("static HTML adapter pagination", () => {
  it("follows distinct pages, resolves from each final URL, and deduplicates repeated jobs", async () => {
    const first = await fixture("selector-board.html");
    const second = `<article class="opening"><h2 class="title">Backend Developer</h2><a class="apply" href="/positions/backend-7"></a></article>
      <article class="opening"><h2 class="title">Platform Engineer</h2><a class="apply" href="../positions/platform-9"></a></article>`;
    const network = memoryFetch({
      [source.url]: response(first, "https://careers.example.com/departments/jobs"),
      "https://careers.example.com/jobs?page=2": response(
        second,
        "https://careers.example.com/archive/page-2",
      ),
    });

    const result = await createStaticHtmlAdapter(network.fetch).scrape({
      ...source,
      adapterConfig: selectors,
    });

    expect(network.urls).toEqual([source.url, "https://careers.example.com/jobs?page=2"]);
    expect(result).toMatchObject({ complete: true, emptyResultConfirmed: false, diagnostics: [] });
    expect(result.jobs.map((job) => job.title)).toEqual([
      "Backend Developer",
      "Frontend Engineer",
      "Platform Engineer",
    ]);
    expect(result.jobs.at(-1)?.canonicalUrl).toBe(
      "https://careers.example.com/positions/platform-9",
    );
    expect(ScrapeResultSchema.safeParse(result).success).toBe(true);
  });

  it("uses the caller signal for every pagination request and stops a hanging later page", async () => {
    const first = `<article class="opening"><h2 class="title">Engineer</h2><a class="apply" href="/jobs/1"></a></article><a class="next" href="/page-2"></a>`;
    const signals: Array<AbortSignal | null | undefined> = [];
    let releaseSecondPage: (() => void) | undefined;
    let markSecondPageStarted: (() => void) | undefined;
    const secondPageStarted = new Promise<void>((resolve) => {
      markSecondPageStarted = resolve;
    });
    const fetch: SafeFetch = async (url, init) => {
      signals.push(init?.signal);
      if (url === source.url) return response(first, source.url);
      markSecondPageStarted?.();
      return await new Promise<Response>((resolve, reject) => {
        const abort = () =>
          reject(init?.signal?.reason ?? new DOMException("aborted", "AbortError"));
        init?.signal?.addEventListener("abort", abort, { once: true });
        releaseSecondPage = () => {
          init?.signal?.removeEventListener("abort", abort);
          resolve(response("", "https://careers.example.com/page-2"));
        };
      });
    };
    const controller = new AbortController();
    const adapter = createStaticHtmlAdapter(fetch);
    const scrape = adapter.scrape as unknown as (
      input: SourceConfig,
      context: { signal: AbortSignal },
    ) => ReturnType<typeof adapter.scrape>;

    const running = scrape({ ...source, adapterConfig: selectors }, { signal: controller.signal });
    await secondPageStarted;
    controller.abort(new DOMException("scan deadline reached", "AbortError"));
    await Promise.resolve();
    const propagatedBeforeRelease = signals.every((signal) => signal === controller.signal);
    releaseSecondPage?.();
    const result = await running;

    expect(signals).toHaveLength(2);
    expect(propagatedBeforeRelease).toBe(true);
    expect(result).toMatchObject({
      complete: false,
      jobs: [{ title: "Engineer" }],
      diagnostics: [{ category: "pagination_incomplete" }],
    });
  });

  it("marks a pagination loop incomplete and does not leak page content", async () => {
    const secret = "PRIVATE-TOKEN-IN-PAGE";
    const looping = `<article class="opening"><h2 class="title">Engineer</h2><a class="apply" href="/jobs/1"></a></article><a class="next" href="/jobs"></a>${secret}`;
    const result = await createStaticHtmlAdapter(
      memoryFetch({ [source.url]: looping }).fetch,
    ).scrape({
      ...source,
      adapterConfig: selectors,
    });

    expect(result).toMatchObject({
      complete: false,
      emptyResultConfirmed: false,
      diagnostics: [{ category: "pagination_incomplete", retryable: false }],
    });
    expect(JSON.stringify(result.diagnostics)).not.toContain(secret);
  });

  it("detects a loop through a final redirect URL before requesting that page twice", async () => {
    const page = `<article class="opening"><h2 class="title">Engineer</h2><a class="apply" href="/jobs/1"></a></article><a class="next" href="/actual"></a>`;
    const network = memoryFetch({
      [source.url]: response(page, "https://careers.example.com/actual"),
    });

    const result = await createStaticHtmlAdapter(network.fetch).scrape({
      ...source,
      adapterConfig: selectors,
    });

    expect(network.urls).toEqual([source.url]);
    expect(result).toMatchObject({
      complete: false,
      diagnostics: [{ category: "pagination_incomplete", retryable: false }],
    });
  });

  it("treats a fragment-only next link as the same network page", async () => {
    const page = `<article class="opening"><h2 class="title">Engineer</h2><a class="apply" href="/jobs/1"></a></article><a class="next" href="#openings"></a>`;
    const network = memoryFetch({ [source.url]: page });

    const result = await createStaticHtmlAdapter(network.fetch).scrape({
      ...source,
      adapterConfig: selectors,
    });

    expect(network.urls).toEqual([source.url]);
    expect(result.diagnostics[0]?.category).toBe("pagination_incomplete");
  });

  it("marks a later-page request failure incomplete while preserving earlier jobs", async () => {
    const first = `<article class="opening"><h2 class="title">Engineer</h2><a class="apply" href="/jobs/1"></a></article><a class="next" href="/page-2"></a>`;
    const result = await createStaticHtmlAdapter(
      memoryFetch({
        [source.url]: first,
        "https://careers.example.com/page-2": new Error("network timeout"),
      }).fetch,
    ).scrape({ ...source, adapterConfig: selectors });

    expect(result).toMatchObject({
      complete: false,
      jobs: [{ title: "Engineer" }],
      diagnostics: [{ category: "pagination_incomplete", retryable: true }],
    });
  });

  it("marks a later-page body read failure as pagination incomplete and preserves earlier jobs", async () => {
    const first = `<article class="opening"><h2 class="title">Engineer</h2><a class="apply" href="/jobs/1"></a></article><a class="next" href="/page-2"></a>`;
    const broken = response("", "https://careers.example.com/page-2");
    Object.defineProperty(broken, "text", {
      value: async () => {
        throw new Error("body stream failed");
      },
    });
    const result = await createStaticHtmlAdapter(
      memoryFetch({ [source.url]: first, "https://careers.example.com/page-2": broken }).fetch,
    ).scrape({ ...source, adapterConfig: selectors });

    expect(result.jobs.map(({ title }) => title)).toEqual(["Engineer"]);
    expect(result.diagnostics.map(({ category }) => category)).toContain("pagination_incomplete");
  });

  it("marks malformed later-page markup as pagination incomplete and preserves earlier jobs", async () => {
    const first = `<article class="opening"><h2 class="title">Engineer</h2><a class="apply" href="/jobs/1"></a></article><a class="next" href="/page-2"></a>`;
    const malformed = `<script type="application/ld+json">{"@type":"JobPosting",}</script>`;
    const result = await createStaticHtmlAdapter(
      memoryFetch({ [source.url]: first, "https://careers.example.com/page-2": malformed }).fetch,
    ).scrape({ ...source, adapterConfig: selectors });

    expect(result.jobs.map(({ title }) => title)).toEqual(["Engineer"]);
    expect(result.diagnostics.map(({ category }) => category)).toContain("pagination_incomplete");
  });

  it("stops after 25 pages and marks a remaining next link incomplete", async () => {
    const pages: Record<string, string> = {};
    for (let page = 1; page <= 25; page += 1) {
      const url = page === 1 ? source.url : `https://careers.example.com/jobs?page=${page}`;
      pages[url] =
        `<article class="opening"><h2 class="title">Engineer ${page}</h2><a class="apply" href="/jobs/${page}"></a></article><a class="next" href="/jobs?page=${page + 1}"></a>`;
    }
    const network = memoryFetch(pages);
    const result = await createStaticHtmlAdapter(network.fetch).scrape({
      ...source,
      adapterConfig: selectors,
    });

    expect(network.urls).toHaveLength(25);
    expect(result).toMatchObject({
      complete: false,
      diagnostics: [{ category: "pagination_incomplete", retryable: false }],
    });
  });

  it("does not claim an authoritative empty result for malformed JSON-LD", async () => {
    const result = await createStaticHtmlAdapter(
      memoryFetch({
        [source.url]: '<script type="application/ld+json">{"@type":"JobPosting",}</script>',
      }).fetch,
    ).scrape(source);

    expect(result).toMatchObject({
      complete: false,
      emptyResultConfirmed: false,
      jobs: [],
      diagnostics: [{ category: "markup_changed", retryable: false }],
    });
  });
});
