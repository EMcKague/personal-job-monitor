import type { Compensation, ScrapedJob } from "@job-monitor/core";
import {
  configIdentifier,
  decodeEntitiesOnce,
  escapeHtml,
  htmlToPlainText,
  httpsUrl,
  InvalidAdapterPayloadError,
  isRecord,
  optionalString,
  pathIdentifier,
  requiredString,
  scrapeJsonEndpoint,
} from "./adapter-utils";
import type { SafeFetch } from "./safe-fetch";
import type { AdapterDetection, SourceAdapter } from "./types";

const ADAPTER_TYPE = "lever";
const ADAPTER_VERSION = "lever-v0";
const HOSTNAME = "jobs.lever.co";

function interval(value: unknown): Compensation["interval"] {
  if (typeof value !== "string") return null;
  switch (value.trim().toLowerCase().replaceAll("_", "-")) {
    case "hour":
    case "hourly":
    case "per-hour":
    case "per-hour-wage":
      return "hour";
    case "day":
    case "daily":
    case "per-day":
      return "day";
    case "week":
    case "weekly":
    case "per-week":
      return "week";
    case "month":
    case "monthly":
    case "per-month":
      return "month";
    case "year":
    case "annual":
    case "annually":
    case "per-year":
    case "per-year-salary":
      return "year";
    default:
      return null;
  }
}

function compensation(value: unknown): Compensation | null {
  if (!isRecord(value)) return null;
  const minimum = value.min === null || value.min === undefined ? null : value.min;
  const maximum = value.max === null || value.max === undefined ? null : value.max;
  if (
    (minimum !== null &&
      (typeof minimum !== "number" || !Number.isFinite(minimum) || minimum < 0)) ||
    (maximum !== null &&
      (typeof maximum !== "number" || !Number.isFinite(maximum) || maximum < 0)) ||
    (minimum === null && maximum === null) ||
    (minimum !== null && maximum !== null && minimum > maximum)
  ) {
    return null;
  }
  const currency =
    typeof value.currency === "string" && /^[a-z]{3}$/i.test(value.currency.trim())
      ? value.currency.trim().toUpperCase()
      : null;

  return {
    minimum,
    maximum,
    currency,
    interval: interval(value.interval),
  };
}

function locationLabels(categories: Record<string, unknown>): string[] {
  const primary = requiredString(categories, "location");
  const allLocations = categories.allLocations;
  if (allLocations !== undefined && !Array.isArray(allLocations)) {
    throw new InvalidAdapterPayloadError();
  }
  const labels = [primary, ...(allLocations ?? [])].map((value) => {
    if (typeof value !== "string" || value.trim() === "") {
      throw new InvalidAdapterPayloadError();
    }
    return decodeEntitiesOnce(value).trim();
  });
  return [...new Map(labels.map((label) => [label.toLowerCase(), label])).values()];
}

function remoteStatus(value: unknown): ScrapedJob["remoteStatus"] {
  if (typeof value !== "string") return "unknown";
  switch (value.trim().toLowerCase()) {
    case "remote":
      return "remote";
    case "hybrid":
      return "hybrid";
    case "on-site":
    case "onsite":
      return "onsite";
    default:
      return "unknown";
  }
}

function mapJob(value: unknown): ScrapedJob {
  if (!isRecord(value) || !isRecord(value.categories)) throw new InvalidAdapterPayloadError();
  const listValue = value.lists ?? [];
  if (!Array.isArray(listValue)) throw new InvalidAdapterPayloadError();
  const lists = listValue.map((item) => {
    if (!isRecord(item)) throw new InvalidAdapterPayloadError();
    return { title: requiredString(item, "text"), content: requiredString(item, "content") };
  });
  const descriptionPlain = requiredString(value, "descriptionPlain");
  const sourceDescription = optionalString(value, "description");
  const descriptionHtml = [
    sourceDescription ?? `<p>${escapeHtml(descriptionPlain)}</p>`,
    ...lists.map((list) => `<h2>${escapeHtml(list.title)}</h2><ul>${list.content}</ul>`),
  ].join("");
  const compensationText = optionalString(value, "salaryDescriptionPlain")?.trim() ?? null;
  const country = optionalString(value, "country")?.trim().toUpperCase() ?? null;

  return {
    sourceJobId: requiredString(value, "id"),
    canonicalUrl: httpsUrl(requiredString(value, "hostedUrl")),
    title: decodeEntitiesOnce(requiredString(value, "text")).trim(),
    locations: locationLabels(value.categories).map((label) => ({
      label,
      city: null,
      region: null,
      country,
    })),
    remoteStatus: remoteStatus(value.workplaceType),
    compensation: compensation(value.salaryRange),
    compensationText,
    descriptionHtml,
    descriptionText: [
      descriptionPlain.trim(),
      ...lists.flatMap((list) => [list.title.trim(), htmlToPlainText(list.content)]),
    ]
      .filter(Boolean)
      .join("\n\n"),
    sourcePostedAt: null,
    sourceUpdatedAt: null,
    sourceValidThrough: null,
  };
}

function mapPayload(payload: unknown): ScrapedJob[] {
  if (!Array.isArray(payload)) throw new InvalidAdapterPayloadError();
  return payload.map(mapJob);
}

export function createLeverAdapter(fetch: SafeFetch): SourceAdapter {
  return {
    adapterType: ADAPTER_TYPE,
    version: ADAPTER_VERSION,
    async detect(input): Promise<AdapterDetection | null> {
      const site = pathIdentifier(input.url, HOSTNAME);
      return site === null
        ? null
        : {
            adapterType: ADAPTER_TYPE,
            confidence: "high",
            adapterConfig: { site },
          };
    },
    async scrape(source, context) {
      return scrapeJsonEndpoint({
        fetch,
        source,
        ...(context?.signal ? { signal: context.signal } : {}),
        adapterVersion: ADAPTER_VERSION,
        endpoint: () =>
          `https://api.lever.co/v0/postings/${encodeURIComponent(configIdentifier(source, "site", HOSTNAME))}?mode=json`,
        mapPayload,
      });
    },
  };
}
