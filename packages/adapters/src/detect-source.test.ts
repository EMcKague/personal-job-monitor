import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { detectSource } from "./detect-source";
import type { SafeFetch } from "./safe-fetch";

async function fixture(name: string): Promise<string> {
  return readFile(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf8");
}

function htmlFetch(html: string, options: { status?: number; finalUrl?: string } = {}): SafeFetch {
  return async (url) => {
    const response = new Response(html, {
      status: options.status ?? 200,
      headers: { "content-type": "text/html" },
    });
    Object.defineProperty(response, "url", { value: options.finalUrl ?? url });
    return response;
  };
}

describe("source detection", () => {
  it.each([
    ["https://boards.greenhouse.io/acme/jobs/42", "greenhouse", { boardToken: "acme" }],
    ["https://job-boards.greenhouse.io/acme", "greenhouse", { boardToken: "acme" }],
    ["https://jobs.lever.co/acme/abc", "lever", { site: "acme" }],
    ["https://jobs.ashbyhq.com/acme", "ashby", { board: "acme" }],
  ])("classifies a known ATS URL without probing: %s", async (url, adapterType, adapterConfig) => {
    let probed = false;
    const result = await detectSource({
      url,
      fetch: async () => {
        probed = true;
        throw new Error("must not probe");
      },
    });

    expect(probed).toBe(false);
    expect(result).toEqual({
      adapterType,
      runtime: "vercel",
      confidence: "high",
      adapterConfig,
      diagnostics: [],
    });
  });

  it.each(["CAPTCHA Engineer", "Forbidden Planet Web Developer"])(
    "does not treat a legitimate job title as blocking evidence: %s",
    async (title) => {
      const html = `<h1>${title}</h1><script type="application/ld+json">{"@type":"JobPosting","identifier":"legit","title":"${title}","url":"/jobs/legit"}</script>`;
      const result = await detectSource({
        url: "https://careers.example.com/jobs",
        fetch: htmlFetch(html),
      });

      expect(result).toMatchObject({ adapterType: "static-html", diagnostics: [] });
    },
  );

  it("detects provider challenge markup without relying on arbitrary page prose", async () => {
    const result = await detectSource({
      url: "https://careers.example.com/jobs",
      fetch: htmlFetch('<main><div class="g-recaptcha" data-sitekey="fixture"></div></main>'),
    });

    expect(result).toMatchObject({
      adapterType: "unsupported",
      confidence: "high",
      diagnostics: [{ category: "captcha_detected" }],
    });
  });

  it("does not treat human-verification text in JSON-LD or a selector job as a challenge", async () => {
    const jsonLd = await detectSource({
      url: "https://careers.example.com/jobs",
      fetch: htmlFetch(`<body><script type="application/ld+json">{
        "@type":"JobPosting","identifier":"human-verification","title":"Human Verification Engineer","url":"/jobs/human-verification"
      }</script><main>Open roles</main></body>`),
    });
    const selector = await detectSource({
      url: "https://careers.example.com/jobs",
      fetch: htmlFetch(
        '<article class="opening"><h2 class="title">Human Verification Engineer</h2><a class="apply" href="/jobs/human-verification"></a></article>',
      ),
      staticConfig: {
        itemSelector: ".opening",
        titleSelector: ".title",
        urlSelector: ".apply",
      },
    });

    expect(jsonLd).toMatchObject({ adapterType: "static-html", diagnostics: [] });
    expect(selector).toMatchObject({ adapterType: "static-html", diagnostics: [] });
  });

  it("treats an exact human-verification heading as challenge evidence", async () => {
    const result = await detectSource({
      url: "https://careers.example.com/jobs",
      fetch: htmlFetch("<h1>Human Verification</h1><p>Please continue below.</p>"),
    });

    expect(result).toMatchObject({
      adapterType: "unsupported",
      confidence: "high",
      diagnostics: [{ category: "captcha_detected" }],
    });
  });

  it("ignores challenge headings in template and hidden content on a valid static board", async () => {
    const result = await detectSource({
      url: "https://careers.example.com/jobs",
      fetch: htmlFetch(`<body>
        <template><h1>Human Verification</h1></template>
        <h1 hidden>Human Verification</h1>
        <h2 aria-hidden="true">CAPTCHA</h2>
        <div role="heading" style="display: none">Access Denied</div>
        <div role="heading" style="visibility: hidden">CAPTCHA</div>
        <script type="application/ld+json">{
          "@type":"JobPosting","identifier":"visible-job","title":"Software Engineer","url":"/jobs/visible-job"
        }</script>
        <main>Open roles</main>
      </body>`),
    });

    expect(result).toMatchObject({ adapterType: "static-html", diagnostics: [] });
  });

  it("recognizes a visible exact challenge heading after removing hidden descendants", async () => {
    const result = await detectSource({
      url: "https://careers.example.com/jobs",
      fetch: htmlFetch(
        "<h1>Human <span hidden>Engineering</span>Verification</h1><main>Continue below.</main>",
      ),
    });

    expect(result).toMatchObject({
      adapterType: "unsupported",
      confidence: "high",
      diagnostics: [{ category: "captcha_detected" }],
    });
  });

  it("does not classify lookalike or credential-bearing ATS hosts as official", async () => {
    for (const url of [
      "https://jobs.lever.co.attacker.example/acme",
      "https://jobs.ashbyhq.com.evil.example/acme",
      "https://user@boards.greenhouse.io/acme",
    ]) {
      let probes = 0;
      const result = await detectSource({
        url,
        fetch: async (requested) => {
          probes += 1;
          return htmlFetch("<main>Careers</main>")(requested);
        },
      });
      expect(probes).toBe(1);
      expect(result.adapterType).toBe("unsupported");
    }
  });

  it("recognizes an official ATS redirect as supported endpoint evidence", async () => {
    const result = await detectSource({
      url: "https://careers.example.com/jobs",
      fetch: htmlFetch("<main>Lever jobs</main>", { finalUrl: "https://jobs.lever.co/acme" }),
    });

    expect(result).toMatchObject({
      adapterType: "lever",
      runtime: "vercel",
      confidence: "high",
      adapterConfig: { site: "acme" },
      diagnostics: [],
    });
  });

  it("classifies valid JSON-LD and selector evidence for the Vercel runtime", async () => {
    const jsonLd = await detectSource({
      url: "https://careers.example.com/jobs",
      fetch: htmlFetch(await fixture("json-ld-board.html")),
    });
    const selector = await detectSource({
      url: "https://careers.example.com/jobs",
      fetch: htmlFetch(await fixture("selector-board.html")),
      staticConfig: {
        itemSelector: ".opening",
        titleSelector: ".title",
        urlSelector: "a.apply",
      },
    });

    expect(jsonLd).toMatchObject({
      adapterType: "static-html",
      runtime: "vercel",
      confidence: "high",
    });
    expect(selector).toMatchObject({
      adapterType: "static-html",
      runtime: "vercel",
      confidence: "high",
      adapterConfig: { itemSelector: ".opening", titleSelector: ".title", urlSelector: "a.apply" },
    });
  });

  it("requires specific empty-root and script-bundle evidence before assigning Playwright", async () => {
    const shell = await detectSource({
      url: "https://careers.example.com/jobs",
      fetch: htmlFetch(await fixture("javascript-shell.html")),
    });
    const ordinary = await detectSource({
      url: "https://careers.example.com/jobs",
      fetch: htmlFetch('<main><h1>Careers</h1></main><script src="/assets/site.js"></script>'),
    });

    expect(shell).toEqual({
      adapterType: "playwright",
      runtime: "github_actions",
      confidence: "medium",
      adapterConfig: {},
      diagnostics: [],
    });
    expect(ordinary).toMatchObject({
      adapterType: "unsupported",
      runtime: "vercel",
      diagnostics: [{ category: "markup_changed" }],
    });
  });

  it.each([
    ["Please complete the CAPTCHA to continue", "captcha_detected"],
    ["Access denied. Your request has been blocked.", "browser_blocked"],
    ["Automated access is prohibited by this site's policy.", "policy_disallowed"],
  ])("gives policy evidence precedence over browser classification", async (notice, category) => {
    const secret = "?access_token=do-not-leak";
    const result = await detectSource({
      url: `https://careers.example.com/jobs${secret}`,
      fetch: htmlFetch(
        `<div id="__next"></div><script src="/_next/static/app.js"></script><h1>${notice}</h1>`,
      ),
    });

    expect(result).toMatchObject({
      adapterType: "unsupported",
      runtime: "vercel",
      confidence: "high",
      diagnostics: [{ category }],
    });
    expect(JSON.stringify(result)).not.toContain("access_token");
    expect(JSON.stringify(result)).not.toContain("do-not-leak");
  });

  it("separates HTTP denial, request failure, and no-supported-strategy diagnostics", async () => {
    const denied = await detectSource({
      url: "https://careers.example.com/jobs",
      fetch: htmlFetch("Forbidden", { status: 403 }),
    });
    const failed = await detectSource({
      url: "https://careers.example.com/jobs",
      fetch: async () => {
        throw new Error("network timeout");
      },
    });
    const unsupported = await detectSource({
      url: "https://careers.example.com/jobs",
      fetch: htmlFetch("<main>Company culture</main>"),
    });

    expect(denied.diagnostics[0]?.category).toBe("browser_blocked");
    expect(failed.diagnostics[0]?.category).toBe("network_timeout");
    expect(failed.diagnostics[0]?.retryable).toBe(true);
    expect(unsupported.diagnostics[0]).toMatchObject({
      category: "markup_changed",
      retryable: false,
    });
    expect(
      new Set([
        denied.diagnostics[0]?.message,
        failed.diagnostics[0]?.message,
        unsupported.diagnostics[0]?.message,
      ]).size,
    ).toBe(3);
  });
});
