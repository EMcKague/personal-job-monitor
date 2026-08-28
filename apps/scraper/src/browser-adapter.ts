import { detectSource, parseStaticHtml, type StaticHtmlConfig } from "@job-monitor/adapters";
import {
  BROWSER_SOURCE_BUDGET_MS,
  ScrapeResultSchema,
  browserSourceWorkBudgetMs,
  normalizeCanonicalJobUrl,
  type Diagnostic,
  type ScrapedJob,
  type ScrapeResult,
  type SourceAssignment,
} from "@job-monitor/core";
import type { Browser, BrowserContext, Page } from "playwright";
import {
  createProductionRequestPolicy,
  type ProductionBrowserRequestPolicy,
} from "./request-policy";

export const BROWSER_ADAPTER_VERSION = "playwright-v1";
const PAGE_LIMIT = 25;
const NAVIGATION_TIMEOUT_MS = 30_000;
const RENDER_WAIT_MS = 2_000;

type AdapterOptions = {
  policy: ProductionBrowserRequestPolicy;
  externalSignal?: AbortSignal;
};

class AdapterFailure extends Error {
  constructor(readonly diagnostic: Diagnostic) {
    super(diagnostic.message);
    this.name = "AdapterFailure";
  }
}

class BrowserInfrastructureFailure extends Error {
  constructor(readonly original: unknown) {
    super("Browser infrastructure failed");
    this.name = "BrowserInfrastructureFailure";
  }
}

function diagnostic(
  category: Diagnostic["category"],
  message: string,
  retryable: boolean,
): Diagnostic {
  return { category, message, retryable };
}

const policyDiagnostic = (): Diagnostic =>
  diagnostic(
    "policy_disallowed",
    "The careers page did not pass the public HTTPS browser policy.",
    false,
  );

const budgetDiagnostic = (): Diagnostic =>
  diagnostic("time_budget_exceeded", "The browser source exceeded its time budget.", false);

function result(
  assignment: SourceAssignment,
  startedAt: string,
  value: {
    complete: boolean;
    emptyResultConfirmed: boolean;
    jobs: ScrapedJob[];
    diagnostics: Diagnostic[];
  },
): ScrapeResult {
  return ScrapeResultSchema.parse({
    sourceId: assignment.id,
    adapterVersion: BROWSER_ADAPTER_VERSION,
    startedAt,
    finishedAt: new Date().toISOString(),
    ...value,
  });
}

function failedResult(
  assignment: SourceAssignment,
  startedAt: string,
  failure: Diagnostic,
  jobs: ScrapedJob[] = [],
): ScrapeResult {
  return result(assignment, startedAt, {
    complete: false,
    emptyResultConfirmed: false,
    jobs,
    diagnostics: [failure],
  });
}

function selectorConfig(assignment: SourceAssignment): StaticHtmlConfig | undefined {
  const selectorKeys = [
    "itemSelector",
    "titleSelector",
    "urlSelector",
    "locationSelector",
    "descriptionSelector",
    "nextPageSelector",
  ];
  return selectorKeys.some((key) => assignment.adapterConfig[key] !== undefined)
    ? (assignment.adapterConfig as StaticHtmlConfig)
    : undefined;
}

function remaining(deadline: number): number {
  return Math.max(0, deadline - Date.now());
}

function assertWithinBudget(deadline: number, signal: AbortSignal): void {
  if (signal.aborted || remaining(deadline) === 0) throw new AdapterFailure(budgetDiagnostic());
}

function pageIdentity(input: string): string {
  const url = new URL(input);
  url.hash = "";
  return url.toString();
}

function deduplicate(jobs: ScrapedJob[]): ScrapedJob[] {
  const stableUrls = new Set(
    jobs
      .filter(({ sourceJobId }) => sourceJobId !== null)
      .map(({ canonicalUrl }) => normalizeCanonicalJobUrl(canonicalUrl)),
  );
  const seen = new Set<string>();
  return jobs.filter((job) => {
    const url = normalizeCanonicalJobUrl(job.canonicalUrl);
    if (job.sourceJobId === null && stableUrls.has(url)) return false;
    const key = job.sourceJobId === null ? `url:${url}` : `id:${job.sourceJobId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function responseFailure(status: number): AdapterFailure | null {
  if (status >= 200 && status < 300) return null;
  return new AdapterFailure(
    diagnostic(
      status === 429 ? "rate_limited" : "http_error",
      `The careers page returned HTTP ${status}.`,
      status === 408 || status === 429 || status >= 500,
    ),
  );
}

function unexpectedFailure(error: unknown): Diagnostic {
  if (error instanceof AdapterFailure) return error.diagnostic;
  const name = error instanceof Error ? error.name : "";
  if (/timeout/i.test(name)) {
    return diagnostic("network_timeout", "The careers page navigation timed out.", true);
  }
  return diagnostic("unexpected_error", "The browser source failed unexpectedly.", true);
}

function isClosedBrowserFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return /(?:browser|target|page|context).*(?:closed|disconnected)|browser has been closed/i.test(
    message,
  );
}

function configurePage(page: Page): void {
  page.on("popup", (popup) => {
    void popup.close().catch(() => undefined);
  });
  page.on("download", (download) => {
    void download.cancel().catch(() => undefined);
  });
}

function installBrowserEgressGuards(): void {
  const scope = globalThis as typeof globalThis & Record<string, unknown>;
  for (const name of [
    "EventSource",
    "fetchLater",
    "FetchLaterResult",
    "RTCPeerConnection",
    "SharedWorker",
    "TCPSocket",
    "UDPSocket",
    "WebSocket",
    "WebSocketStream",
    "WebTransport",
    "Worker",
    "webkitRTCPeerConnection",
  ]) {
    try {
      Object.defineProperty(scope, name, {
        configurable: false,
        enumerable: false,
        value: undefined,
        writable: false,
      });
    } catch {
      // Chromium may omit an API entirely or expose an already-immutable property.
    }
  }
  try {
    Object.defineProperty(scope, "open", {
      configurable: false,
      enumerable: false,
      value: () => null,
      writable: false,
    });
  } catch {
    // Popup events are also closed at the page/context boundaries.
  }
  try {
    Object.defineProperty(Object.getPrototypeOf(navigator) as object, "sendBeacon", {
      configurable: false,
      enumerable: false,
      value: () => false,
      writable: false,
    });
  } catch {
    // Non-document globals do not expose navigator; browser pages do.
  }
}

async function waitForRenderedContent(
  page: Page,
  config: StaticHtmlConfig | undefined,
  deadline: number,
): Promise<void> {
  const timeout = Math.min(RENDER_WAIT_MS, remaining(deadline));
  if (timeout === 0) throw new AdapterFailure(budgetDiagnostic());
  const signals = [
    "script[type='application/ld+json']",
    ".g-recaptcha",
    ".h-captcha",
    "[data-sitekey]",
    "h1",
    "h2",
    ...(config === undefined ? [] : [config.itemSelector]),
  ].join(",");
  try {
    await page.locator(signals).first().waitFor({ state: "attached", timeout });
  } catch {
    // Ambiguous empty pages are handled by the parser rather than by a timing exception.
  }
}

function memoryResponse(html: string, url: string, status: number): Response {
  const response = new Response(html, { status, headers: { "content-type": "text/html" } });
  Object.defineProperty(response, "url", { value: url });
  return response;
}

async function blockedPageDiagnostic(
  html: string,
  url: string,
  status: number,
): Promise<Diagnostic | null> {
  const detection = await detectSource({
    url,
    fetch: async () => memoryResponse(html, url, status),
  });
  const blocked = detection.diagnostics.find(({ category }) =>
    ["captcha_detected", "policy_disallowed", "browser_blocked"].includes(category),
  );
  if (blocked === undefined) return null;
  if (blocked.category === "captcha_detected") {
    return diagnostic(
      "captcha_detected",
      "The careers page requires human verification and cannot be automated.",
      false,
    );
  }
  return diagnostic(
    "policy_disallowed",
    "The careers page denied or disallowed automated access.",
    false,
  );
}

async function navigate(
  page: Page,
  url: string,
  policy: ProductionBrowserRequestPolicy,
  config: StaticHtmlConfig | undefined,
  deadline: number,
  signal: AbortSignal,
): Promise<{ html: string; url: string; status: number }> {
  assertWithinBudget(deadline, signal);
  await policy.validateNavigation(url);
  const response = await page.goto(url, {
    waitUntil: "domcontentloaded",
    timeout: Math.min(NAVIGATION_TIMEOUT_MS, remaining(deadline)),
  });
  await waitForRenderedContent(page, config, deadline);
  assertWithinBudget(deadline, signal);
  const finalUrl = page.url();
  await policy.validateNavigation(finalUrl);
  return { html: await page.content(), url: finalUrl, status: response?.status() ?? 200 };
}

async function enrichDescriptions(
  context: BrowserContext,
  jobs: ScrapedJob[],
  descriptionSelector: string | undefined,
  policy: ProductionBrowserRequestPolicy,
  deadline: number,
  signal: AbortSignal,
): Promise<{ jobs: ScrapedJob[]; failure: Diagnostic | null }> {
  if (
    descriptionSelector === undefined ||
    jobs.every(({ descriptionText }) => descriptionText !== "")
  ) {
    return { jobs, failure: null };
  }

  const enriched = [...jobs];
  const detailPage = await context.newPage();
  configurePage(detailPage);
  try {
    for (const [index, job] of enriched.entries()) {
      if (job.descriptionText !== "") continue;
      try {
        const rendered = await navigate(
          detailPage,
          job.canonicalUrl,
          policy,
          undefined,
          deadline,
          signal,
        );
        const blocked = await blockedPageDiagnostic(rendered.html, rendered.url, rendered.status);
        if (blocked !== null) return { jobs: enriched, failure: blocked };
        if (policy.violated) return { jobs: enriched, failure: policyDiagnostic() };
        const failure = responseFailure(rendered.status);
        if (failure !== null) throw failure;

        const description = detailPage.locator(descriptionSelector).first();
        await description.waitFor({
          state: "attached",
          timeout: Math.min(RENDER_WAIT_MS, remaining(deadline)),
        });
        const ephemeralDetail = await description.evaluate(
          (element, input) => {
            const article = document.createElement("article");
            article.dataset.browserDetailJob = "true";
            const title = document.createElement("h1");
            title.dataset.browserDetailTitle = "true";
            title.textContent = input.title;
            const link = document.createElement("a");
            link.dataset.browserDetailUrl = "true";
            link.href = input.url;
            const clonedDescription = element.cloneNode(true) as HTMLElement;
            clonedDescription.dataset.browserDetailDescription = "true";
            article.append(title, link, clonedDescription);
            return article.outerHTML;
          },
          { title: job.title, url: job.canonicalUrl },
        );
        const parsedDetail = parseStaticHtml({
          html: ephemeralDetail,
          baseUrl: job.canonicalUrl,
          config: {
            itemSelector: "[data-browser-detail-job]",
            titleSelector: "[data-browser-detail-title]",
            urlSelector: "[data-browser-detail-url]",
            descriptionSelector: "[data-browser-detail-description]",
          },
        }).jobs[0];
        if (parsedDetail === undefined) {
          throw new AdapterFailure(
            diagnostic(
              "markup_changed",
              "The rendered job description could not be parsed.",
              false,
            ),
          );
        }
        enriched[index] = {
          ...job,
          descriptionHtml: parsedDetail.descriptionHtml,
          descriptionText: parsedDetail.descriptionText,
        };
      } catch (error) {
        if (isClosedBrowserFailure(error)) throw error;
        if (policy.violated) return { jobs: enriched, failure: policyDiagnostic() };
        return { jobs: enriched, failure: unexpectedFailure(error) };
      }
    }
    return { jobs: enriched, failure: null };
  } finally {
    await detailPage.close().catch(() => undefined);
  }
}

async function runAdapter(
  browser: Browser,
  assignment: SourceAssignment,
  options: AdapterOptions,
): Promise<ScrapeResult> {
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const deadline =
    startedMs + browserSourceWorkBudgetMs(Math.min(assignment.budgetMs, BROWSER_SOURCE_BUDGET_MS));
  const budgetController = new AbortController();
  let budgetExpired = false;
  let context: BrowserContext | undefined;

  const onExternalAbort = (): void => {
    budgetController.abort();
    void context?.close().catch(() => undefined);
  };
  if (options.externalSignal?.aborted) onExternalAbort();
  else options.externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

  const timer = setTimeout(
    () => {
      budgetExpired = true;
      budgetController.abort();
      void context?.close().catch(() => undefined);
    },
    Math.max(1, remaining(deadline)),
  );

  try {
    try {
      await options.policy.validateNavigation(assignment.url);
    } catch {
      return failedResult(assignment, startedAt, policyDiagnostic());
    }
    assertWithinBudget(deadline, budgetController.signal);

    let config: StaticHtmlConfig | undefined;
    try {
      config = selectorConfig(assignment);
      if (config !== undefined) {
        parseStaticHtml({ html: "", baseUrl: assignment.url, config });
      }
    } catch {
      return failedResult(
        assignment,
        startedAt,
        diagnostic("payload_invalid", "The browser selector configuration is invalid.", false),
      );
    }

    try {
      context = await browser.newContext({
        acceptDownloads: false,
        serviceWorkers: "block",
        ignoreHTTPSErrors: false,
      });
    } catch (error) {
      throw new BrowserInfrastructureFailure(error);
    }
    await options.policy.install(context, budgetController.signal);
    await context.addInitScript(installBrowserEgressGuards);
    const page = await context.newPage();
    configurePage(page);
    context.on("page", (createdPage) => {
      void createdPage
        .opener()
        .then((opener) => (opener === null ? undefined : createdPage.close()))
        .catch(() => undefined);
    });

    const collected: ScrapedJob[] = [];
    const visited = new Set<string>();
    let currentUrl: string | null = assignment.url;
    let scrapeFailure: Diagnostic | null = null;
    let allAuthoritative = true;
    let finalEmptyConfirmed = false;

    for (let pageIndex = 0; currentUrl !== null && pageIndex < PAGE_LIMIT; pageIndex += 1) {
      if (visited.has(pageIdentity(currentUrl))) {
        scrapeFailure = diagnostic(
          "pagination_incomplete",
          "Browser pagination formed a loop.",
          false,
        );
        break;
      }
      visited.add(pageIdentity(currentUrl));

      try {
        const rendered = await navigate(
          page,
          currentUrl,
          options.policy,
          config,
          deadline,
          budgetController.signal,
        );
        if (options.policy.violated) throw new AdapterFailure(policyDiagnostic());
        const finalIdentity = pageIdentity(rendered.url);
        if (finalIdentity !== pageIdentity(currentUrl)) {
          if (visited.has(finalIdentity)) {
            throw new AdapterFailure(
              diagnostic(
                "pagination_incomplete",
                "Browser pagination redirected in a loop.",
                false,
              ),
            );
          }
          visited.add(finalIdentity);
        }

        const blocked = await blockedPageDiagnostic(rendered.html, rendered.url, rendered.status);
        if (blocked !== null) throw new AdapterFailure(blocked);
        const failure = responseFailure(rendered.status);
        if (failure !== null) throw failure;

        const parsed = parseStaticHtml({
          html: rendered.html,
          baseUrl: rendered.url,
          ...(config === undefined ? {} : { config }),
        });
        collected.push(...parsed.jobs);
        allAuthoritative &&= parsed.authoritative;
        finalEmptyConfirmed = parsed.emptyConfirmed;
        if (parsed.malformed) {
          scrapeFailure = diagnostic(
            pageIndex === 0 ? "markup_changed" : "pagination_incomplete",
            pageIndex === 0
              ? "Some rendered job markup was invalid."
              : "A later rendered page contained invalid job markup.",
            false,
          );
          break;
        }

        currentUrl = parsed.nextPageUrl;
        if (currentUrl !== null && visited.has(pageIdentity(currentUrl))) {
          scrapeFailure = diagnostic(
            "pagination_incomplete",
            "Browser pagination formed a loop.",
            false,
          );
          break;
        }
        if (pageIndex === PAGE_LIMIT - 1 && currentUrl !== null) {
          scrapeFailure = diagnostic(
            "pagination_incomplete",
            "Browser pagination exceeded the 25-page limit.",
            false,
          );
          break;
        }
      } catch (error) {
        if (isClosedBrowserFailure(error)) throw error;
        if (options.policy.violated) {
          scrapeFailure = policyDiagnostic();
        } else {
          const failure = unexpectedFailure(error);
          scrapeFailure =
            pageIndex === 0 ||
            failure.category === "captcha_detected" ||
            failure.category === "policy_disallowed"
              ? failure
              : diagnostic(
                  "pagination_incomplete",
                  "A later rendered pagination request failed.",
                  failure.retryable,
                );
        }
        break;
      }
    }

    let uniqueJobs = deduplicate(collected);
    if (scrapeFailure === null && !options.policy.violated && !budgetController.signal.aborted) {
      const enriched = await enrichDescriptions(
        context,
        uniqueJobs,
        config?.descriptionSelector,
        options.policy,
        deadline,
        budgetController.signal,
      );
      uniqueJobs = enriched.jobs;
      scrapeFailure ??= enriched.failure;
    }
    if (options.policy.violated) scrapeFailure = policyDiagnostic();
    if (budgetExpired || budgetController.signal.aborted) scrapeFailure = budgetDiagnostic();
    if (scrapeFailure === null && !allAuthoritative) {
      scrapeFailure = diagnostic(
        "markup_changed",
        "No authoritative rendered job data was found.",
        false,
      );
    }

    return result(assignment, startedAt, {
      complete: scrapeFailure === null,
      emptyResultConfirmed:
        scrapeFailure === null && uniqueJobs.length === 0 && finalEmptyConfirmed,
      jobs: uniqueJobs,
      diagnostics: scrapeFailure === null ? [] : [scrapeFailure],
    });
  } catch (error) {
    if (error instanceof BrowserInfrastructureFailure) throw error.original;
    if (options.policy.violated) return failedResult(assignment, startedAt, policyDiagnostic());
    if (budgetExpired || budgetController.signal.aborted) {
      return failedResult(assignment, startedAt, budgetDiagnostic());
    }
    if (isClosedBrowserFailure(error)) throw error;
    return failedResult(assignment, startedAt, unexpectedFailure(error));
  } finally {
    clearTimeout(timer);
    budgetController.abort();
    options.externalSignal?.removeEventListener("abort", onExternalAbort);
    await context?.close().catch(() => undefined);
  }
}

export async function scrapeBrowserSource(
  browser: Browser,
  assignment: SourceAssignment,
): Promise<ScrapeResult> {
  return runAdapter(browser, assignment, {
    policy: createProductionRequestPolicy(),
  });
}

export async function scrapeBrowserSourceWithSignal(
  browser: Browser,
  assignment: SourceAssignment,
  signal: AbortSignal,
): Promise<ScrapeResult> {
  return runAdapter(browser, assignment, {
    policy: createProductionRequestPolicy(),
    externalSignal: signal,
  });
}
