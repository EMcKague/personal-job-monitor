import {
  ScrapeResultSchema,
  ScrapedJobSchema,
  normalizeCanonicalJobUrl,
  type Compensation,
  type Diagnostic,
  type ScrapedJob,
  type SourceConfig,
} from "@job-monitor/core";
import { load, type CheerioAPI } from "cheerio";
import { decodeEntitiesOnce, htmlToPlainText, isRecord } from "./adapter-utils";
import type { SafeFetch } from "./safe-fetch";
import type { AdapterDetection, SourceAdapter } from "./types";

const ADAPTER_TYPE = "static-html";
const ADAPTER_VERSION = "static-html-v1";
const PAGE_LIMIT = 25;

export type StaticHtmlConfig = {
  itemSelector: string;
  titleSelector: string;
  urlSelector: string;
  locationSelector?: string;
  descriptionSelector?: string;
  nextPageSelector?: string;
};

export type ParseStaticHtmlInput = {
  html: string;
  baseUrl: string;
  config?: StaticHtmlConfig | Record<string, unknown>;
};

export type ParsedStaticHtml = {
  jobs: ScrapedJob[];
  nextPageUrl: string | null;
  authoritative: boolean;
  emptyConfirmed: boolean;
  malformed: boolean;
};

function text(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const result = decodeEntitiesOnce(String(value)).replace(/\s+/g, " ").trim();
  return result === "" ? null : result;
}

function absoluteHttpsUrl(value: unknown, baseUrl: string): string | null {
  const input = text(value);
  if (input === null) return null;
  try {
    const url = new URL(input, baseUrl);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function timestamp(value: unknown): string | null {
  const input = text(value);
  if (input === null) return null;
  const date = new Date(input);
  return Number.isNaN(date.valueOf()) ? null : date.toISOString();
}

function identifier(value: unknown): string | null {
  if (Array.isArray(value)) {
    for (const candidate of value) {
      const result = identifier(candidate);
      if (result !== null) return result;
    }
    return null;
  }
  const direct = text(value);
  if (direct !== null) return direct;
  if (!isRecord(value)) return null;
  return text(value.value);
}

function typeIncludesJobPosting(value: unknown): boolean {
  const values = Array.isArray(value) ? value : [value];
  return values.some((candidate) => {
    const name = text(candidate);
    return name !== null && /(?:^|[/#:])JobPosting$/i.test(name);
  });
}

function country(value: unknown): string | null {
  if (isRecord(value)) return text(value.name) ?? text(value["@id"]);
  return text(value);
}

function location(value: unknown): ScrapedJob["locations"][number] | null {
  if (!isRecord(value)) return null;
  const addressValue = value.address;
  const address = isRecord(addressValue) ? addressValue : isRecord(value) ? value : null;
  const city = address === null ? null : text(address.addressLocality);
  const region = address === null ? null : text(address.addressRegion);
  const nation = address === null ? null : country(address.addressCountry);
  const label = text(value.name) ?? [city, region, nation].filter(Boolean).join(", ");
  if (label === "") return null;
  return { label, city, region, country: nation };
}

function locations(value: unknown): ScrapedJob["locations"] {
  const inputs = Array.isArray(value)
    ? value
    : value === undefined || value === null
      ? []
      : [value];
  const mapped = inputs
    .map(location)
    .filter((item): item is NonNullable<typeof item> => item !== null);
  return [...new Map(mapped.map((item) => [item.label.toLowerCase(), item])).values()];
}

function compensationInterval(value: unknown): Compensation["interval"] {
  const unit =
    text(value)
      ?.toLowerCase()
      .replace(/^per\s+/, "") ?? "";
  if (/^(?:1\s*)?hour(?:ly)?$/.test(unit)) return "hour";
  if (/^(?:(?:1\s*)?day|daily)$/.test(unit)) return "day";
  if (/^(?:(?:1\s*)?week|weekly)$/.test(unit)) return "week";
  if (/^(?:(?:1\s*)?month|monthly)$/.test(unit)) return "month";
  if (/^(?:(?:1\s*)?year|annual(?:ly)?)$/.test(unit)) return "year";
  return null;
}

function finiteNonnegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function compensation(value: unknown): Compensation | null {
  const inputs = Array.isArray(value) ? value : [value];
  for (const input of inputs) {
    if (!isRecord(input)) continue;
    const amount = input.value;
    const quantitative = isRecord(amount) ? amount : null;
    const direct = finiteNonnegative(amount);
    const minimum = direct ?? finiteNonnegative(quantitative?.minValue ?? quantitative?.value);
    const maximum = direct ?? finiteNonnegative(quantitative?.maxValue ?? quantitative?.value);
    if (minimum === null && maximum === null) continue;
    if (minimum !== null && maximum !== null && minimum > maximum) continue;
    const currencyValue = text(input.currency);
    const currency =
      currencyValue !== null && /^[a-z]{3}$/i.test(currencyValue)
        ? currencyValue.toUpperCase()
        : null;
    return {
      minimum,
      maximum,
      currency,
      interval: compensationInterval(quantitative?.unitText ?? input.unitText),
    };
  }
  return null;
}

function remoteStatus(
  job: Record<string, unknown>,
  mappedLocations: ScrapedJob["locations"],
): ScrapedJob["remoteStatus"] {
  const types = Array.isArray(job.jobLocationType) ? job.jobLocationType : [job.jobLocationType];
  if (types.some((value) => /telecommute|remote/i.test(text(value) ?? ""))) return "remote";
  if (mappedLocations.some(({ label }) => /\bremote\b/i.test(label))) return "remote";
  return "unknown";
}

function description(value: unknown): { html: string; plain: string } {
  const source = typeof value === "string" ? value.trim() : "";
  return { html: source, plain: htmlToPlainText(source) };
}

function mapJsonLdJob(value: Record<string, unknown>, baseUrl: string): ScrapedJob | null {
  const title = text(value.title);
  const canonicalUrl = absoluteHttpsUrl(value.url, baseUrl);
  if (title === null || canonicalUrl === null) return null;
  const mappedLocations = locations(value.jobLocation);
  const mappedDescription = description(value.description);
  return ScrapedJobSchema.parse({
    sourceJobId: identifier(value.identifier),
    canonicalUrl,
    title,
    locations: mappedLocations,
    remoteStatus: remoteStatus(value, mappedLocations),
    compensation: compensation(value.baseSalary),
    compensationText: null,
    descriptionHtml: mappedDescription.html,
    descriptionText: mappedDescription.plain,
    sourcePostedAt: timestamp(value.datePosted),
    sourceUpdatedAt: null,
    sourceValidThrough: timestamp(value.validThrough),
  });
}

function flattenJsonLd(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap(flattenJsonLd);
  if (!isRecord(value)) return [value];
  const graph = value["@graph"];
  return graph === undefined ? [value] : [value, ...flattenJsonLd(graph)];
}

function staticConfig(value: StaticHtmlConfig | Record<string, unknown>): StaticHtmlConfig {
  const required = ["itemSelector", "titleSelector", "urlSelector"] as const;
  for (const key of required) {
    if (typeof value[key] !== "string" || value[key].trim() === "") {
      throw new Error("invalid static HTML selector configuration");
    }
  }
  const config: StaticHtmlConfig = {
    itemSelector: String(value.itemSelector).trim(),
    titleSelector: String(value.titleSelector).trim(),
    urlSelector: String(value.urlSelector).trim(),
  };
  for (const key of ["locationSelector", "descriptionSelector", "nextPageSelector"] as const) {
    const option = value[key];
    if (option === undefined) continue;
    if (typeof option !== "string" || option.trim() === "") {
      throw new Error("invalid static HTML selector configuration");
    }
    config[key] = option.trim();
  }
  return config;
}

function validateSelectorSyntax($: CheerioAPI, config: StaticHtmlConfig): void {
  try {
    for (const selector of Object.values(config)) $(selector);
  } catch {
    throw new Error("invalid static HTML selector configuration");
  }
}

function deduplicate(jobs: ScrapedJob[]): ScrapedJob[] {
  const stableUrls = new Set(
    jobs
      .filter(({ sourceJobId }) => sourceJobId !== null)
      .map(({ canonicalUrl }) => normalizeCanonicalJobUrl(canonicalUrl)),
  );
  const seen = new Set<string>();
  return jobs.filter((job) => {
    const normalizedUrl = normalizeCanonicalJobUrl(job.canonicalUrl);
    if (job.sourceJobId === null && stableUrls.has(normalizedUrl)) return false;
    const key = job.sourceJobId === null ? `url:${normalizedUrl}` : `id:${job.sourceJobId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function pageIdentity(value: string): string {
  const url = new URL(value);
  url.hash = "";
  return url.toString();
}

function explicitEmptyEvidence($: CheerioAPI): boolean {
  const visible = $("body").text().replace(/\s+/g, " ").trim();
  return /\b(?:no (?:open |current )?(?:positions|openings|jobs)|there are no open positions|no jobs available)\b/i.test(
    visible,
  );
}

function parseSelectors(
  $: CheerioAPI,
  baseUrl: string,
  config: StaticHtmlConfig,
): {
  jobs: ScrapedJob[];
  malformed: boolean;
} {
  const jobs: ScrapedJob[] = [];
  let malformed = false;
  let items;
  try {
    items = $(config.itemSelector);
  } catch {
    throw new Error("invalid static HTML selector configuration");
  }
  items.each((_index, item) => {
    try {
      const card = $(item);
      const title = text(card.find(config.titleSelector).first().text());
      const link = card.find(config.urlSelector).first();
      const canonicalUrl = absoluteHttpsUrl(link.attr("href"), baseUrl);
      if (title === null || canonicalUrl === null) {
        malformed = true;
        return;
      }
      const label =
        config.locationSelector === undefined
          ? null
          : text(card.find(config.locationSelector).first().text());
      const descriptionHtml =
        config.descriptionSelector === undefined
          ? ""
          : (card.find(config.descriptionSelector).first().html()?.trim() ?? "");
      jobs.push(
        ScrapedJobSchema.parse({
          sourceJobId: null,
          canonicalUrl,
          title,
          locations: label === null ? [] : [{ label, city: null, region: null, country: null }],
          remoteStatus: label !== null && /\bremote\b/i.test(label) ? "remote" : "unknown",
          compensation: null,
          compensationText: null,
          descriptionHtml,
          descriptionText: htmlToPlainText(descriptionHtml),
          sourcePostedAt: null,
          sourceUpdatedAt: null,
          sourceValidThrough: null,
        }),
      );
    } catch {
      malformed = true;
    }
  });
  return { jobs, malformed };
}

export function parseStaticHtml(input: ParseStaticHtmlInput): ParsedStaticHtml {
  const config = input.config === undefined ? undefined : staticConfig(input.config);
  const $ = load(input.html);
  if (config !== undefined) validateSelectorSyntax($, config);
  const jobs: ScrapedJob[] = [];
  let malformed = false;
  $("script[type='application/ld+json']").each((_index, script) => {
    const raw = $(script).text();
    try {
      for (const value of flattenJsonLd(JSON.parse(raw) as unknown)) {
        if (!isRecord(value) || !typeIncludesJobPosting(value["@type"])) continue;
        const mapped = mapJsonLdJob(value, input.baseUrl);
        if (mapped === null) malformed = true;
        else jobs.push(mapped);
      }
    } catch {
      malformed = true;
    }
  });

  if (jobs.length === 0 && config !== undefined) {
    const selected = parseSelectors($, input.baseUrl, config);
    jobs.push(...selected.jobs);
    malformed ||= selected.malformed;
  }

  let nextPageUrl: string | null = null;
  if (config?.nextPageSelector !== undefined) {
    try {
      const href = $(config.nextPageSelector).first().attr("href");
      if (href !== undefined) {
        nextPageUrl = absoluteHttpsUrl(href, input.baseUrl);
        if (nextPageUrl === null) malformed = true;
      }
    } catch {
      throw new Error("invalid static HTML selector configuration");
    }
  }

  const uniqueJobs = deduplicate(jobs);
  const emptyConfirmed = uniqueJobs.length === 0 && !malformed && explicitEmptyEvidence($);
  const authoritative = !malformed && (uniqueJobs.length > 0 || emptyConfirmed);
  return { jobs: uniqueJobs, nextPageUrl, authoritative, emptyConfirmed, malformed };
}

function configFromSource(source: SourceConfig): StaticHtmlConfig | undefined {
  const keys = [
    "itemSelector",
    "titleSelector",
    "urlSelector",
    "locationSelector",
    "descriptionSelector",
    "nextPageSelector",
  ];
  return keys.some((key) => source.adapterConfig[key] !== undefined)
    ? staticConfig(source.adapterConfig)
    : undefined;
}

function diagnostic(
  category: Diagnostic["category"],
  message: string,
  retryable: boolean,
): Diagnostic {
  return { category, message, retryable };
}

function fetchFailure(error: unknown): Diagnostic {
  const message = error instanceof Error ? error.message : "";
  if (message === "network timeout") {
    return diagnostic("network_timeout", "The careers page request timed out.", true);
  }
  if (
    /public address|HTTPS URL|required|hostname did not resolve|resolved address/i.test(message)
  ) {
    return diagnostic(
      "policy_disallowed",
      "The careers page did not pass the public HTTPS policy.",
      false,
    );
  }
  return diagnostic("unexpected_error", "The careers page request failed unexpectedly.", true);
}

function scrapeResult(
  source: SourceConfig,
  startedAt: string,
  input: {
    complete: boolean;
    emptyResultConfirmed: boolean;
    jobs: ScrapedJob[];
    diagnostics: Diagnostic[];
  },
) {
  return ScrapeResultSchema.parse({
    sourceId: source.id,
    adapterVersion: ADAPTER_VERSION,
    startedAt,
    finishedAt: new Date().toISOString(),
    ...input,
  });
}

export function createStaticHtmlAdapter(fetch: SafeFetch): SourceAdapter {
  return {
    adapterType: ADAPTER_TYPE,
    version: ADAPTER_VERSION,
    async detect(input): Promise<AdapterDetection | null> {
      if (input.html === undefined) return null;
      const parsed = parseStaticHtml({ html: input.html, baseUrl: input.url });
      return parsed.jobs.length === 0
        ? null
        : {
            adapterType: ADAPTER_TYPE,
            confidence: parsed.malformed ? "medium" : "high",
            adapterConfig: {},
          };
    },
    async scrape(source, context) {
      const startedAt = new Date().toISOString();
      let config: StaticHtmlConfig | undefined;
      try {
        config = configFromSource(source);
      } catch {
        return scrapeResult(source, startedAt, {
          complete: false,
          emptyResultConfirmed: false,
          jobs: [],
          diagnostics: [
            diagnostic("payload_invalid", "The static selector configuration is invalid.", false),
          ],
        });
      }

      const jobs: ScrapedJob[] = [];
      const visited = new Set<string>();
      let currentUrl: string | null = source.url;
      let incompleteDiagnostic: Diagnostic | null = null;
      let specificDiagnostic: Diagnostic | null = null;
      let allAuthoritative = true;
      let finalEmptyConfirmed = false;
      let parsedPages = 0;

      for (let page = 0; currentUrl !== null && page < PAGE_LIMIT; page += 1) {
        const currentIdentity = pageIdentity(currentUrl);
        if (visited.has(currentIdentity)) {
          incompleteDiagnostic = diagnostic(
            "pagination_incomplete",
            "Static pagination formed a loop.",
            false,
          );
          break;
        }
        visited.add(currentIdentity);

        let response: Response;
        try {
          response = await fetch(currentUrl, {
            headers: { accept: "text/html,application/xhtml+xml" },
            ...(context?.signal ? { signal: context.signal } : {}),
          });
        } catch (error) {
          if (page === 0) {
            return scrapeResult(source, startedAt, {
              complete: false,
              emptyResultConfirmed: false,
              jobs: [],
              diagnostics: [fetchFailure(error)],
            });
          }
          const failure = fetchFailure(error);
          incompleteDiagnostic = diagnostic(
            "pagination_incomplete",
            "A later static pagination request failed.",
            failure.retryable,
          );
          break;
        }

        if (!response.ok) {
          const retryable =
            response.status === 408 || response.status === 429 || response.status >= 500;
          if (page === 0) {
            return scrapeResult(source, startedAt, {
              complete: false,
              emptyResultConfirmed: false,
              jobs: [],
              diagnostics: [
                diagnostic(
                  response.status === 429 ? "rate_limited" : "http_error",
                  `The careers page returned HTTP ${response.status}.`,
                  retryable,
                ),
              ],
            });
          }
          incompleteDiagnostic = diagnostic(
            "pagination_incomplete",
            "A later static page returned an HTTP error.",
            retryable,
          );
          break;
        }

        const finalUrl =
          typeof response.url === "string" && response.url !== "" ? response.url : currentUrl;
        const finalIdentity = pageIdentity(finalUrl);
        if (finalIdentity !== currentIdentity) {
          if (visited.has(finalIdentity)) {
            incompleteDiagnostic = diagnostic(
              "pagination_incomplete",
              "Static pagination formed a redirect loop.",
              false,
            );
            break;
          }
          visited.add(finalIdentity);
        }
        let parsed: ParsedStaticHtml;
        try {
          parsed = parseStaticHtml({
            html: await response.text(),
            baseUrl: finalUrl,
            ...(config === undefined ? {} : { config }),
          });
        } catch {
          const payloadDiagnostic = diagnostic(
            "payload_invalid",
            "The static careers page configuration or payload is invalid.",
            false,
          );
          if (page === 0) {
            return scrapeResult(source, startedAt, {
              complete: false,
              emptyResultConfirmed: false,
              jobs: [],
              diagnostics: [payloadDiagnostic],
            });
          }
          incompleteDiagnostic = diagnostic(
            "pagination_incomplete",
            "A later static page could not be parsed.",
            false,
          );
          specificDiagnostic = payloadDiagnostic;
          break;
        }
        parsedPages += 1;
        jobs.push(...parsed.jobs);
        allAuthoritative &&= parsed.authoritative;
        finalEmptyConfirmed = parsed.emptyConfirmed;
        if (parsed.malformed) {
          const markupDiagnostic = diagnostic(
            "markup_changed",
            "Some structured job markup was invalid.",
            false,
          );
          if (page === 0) {
            incompleteDiagnostic ??= markupDiagnostic;
          } else {
            incompleteDiagnostic = diagnostic(
              "pagination_incomplete",
              "A later static page contained invalid job markup.",
              false,
            );
            specificDiagnostic = markupDiagnostic;
          }
        }

        currentUrl = parsed.nextPageUrl;
        if (currentUrl !== null && visited.has(pageIdentity(currentUrl))) {
          incompleteDiagnostic = diagnostic(
            "pagination_incomplete",
            "Static pagination formed a loop.",
            false,
          );
          break;
        }
        if (page === PAGE_LIMIT - 1 && currentUrl !== null) {
          incompleteDiagnostic = diagnostic(
            "pagination_incomplete",
            "Static pagination exceeded the 25-page limit.",
            false,
          );
          break;
        }
      }

      const uniqueJobs = deduplicate(jobs);
      if (incompleteDiagnostic === null && !allAuthoritative) {
        const markupDiagnostic = diagnostic(
          "markup_changed",
          "No authoritative static job data was found.",
          false,
        );
        if (parsedPages > 1) {
          incompleteDiagnostic = diagnostic(
            "pagination_incomplete",
            "A later static page did not contain authoritative job data.",
            false,
          );
          specificDiagnostic = markupDiagnostic;
        } else {
          incompleteDiagnostic = markupDiagnostic;
        }
      }
      return scrapeResult(source, startedAt, {
        complete: incompleteDiagnostic === null,
        emptyResultConfirmed:
          incompleteDiagnostic === null && uniqueJobs.length === 0 && finalEmptyConfirmed,
        jobs: uniqueJobs,
        diagnostics:
          incompleteDiagnostic === null
            ? []
            : [incompleteDiagnostic, ...(specificDiagnostic === null ? [] : [specificDiagnostic])],
      });
    },
  };
}
