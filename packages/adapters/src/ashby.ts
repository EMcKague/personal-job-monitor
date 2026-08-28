import type { Compensation, ScrapedJob } from "@job-monitor/core";
import {
  configIdentifier,
  decodeEntitiesOnce,
  escapeHtml,
  htmlToPlainText,
  httpsUrl,
  InvalidAdapterPayloadError,
  isRecord,
  isoTimestamp,
  optionalString,
  pathIdentifier,
  requiredString,
  scrapeJsonEndpoint,
} from "./adapter-utils";
import type { SafeFetch } from "./safe-fetch";
import type { AdapterDetection, SourceAdapter } from "./types";

const ADAPTER_TYPE = "ashby";
const ADAPTER_VERSION = "ashby-v1";
const HOSTNAME = "jobs.ashbyhq.com";

function compensationInterval(value: unknown): Compensation["interval"] {
  if (typeof value !== "string") return null;
  switch (value.trim().toUpperCase().replace(/\s+/g, " ")) {
    case "1 HOUR":
    case "HOUR":
      return "hour";
    case "1 DAY":
    case "DAY":
      return "day";
    case "1 WEEK":
    case "WEEK":
      return "week";
    case "1 MONTH":
    case "MONTH":
      return "month";
    case "1 YEAR":
    case "YEAR":
      return "year";
    default:
      return null;
  }
}

function salaryCompensation(value: unknown): Compensation | null {
  if (!isRecord(value) || !Array.isArray(value.summaryComponents)) return null;
  const salaryComponents = value.summaryComponents.filter(
    (component) =>
      isRecord(component) &&
      typeof component.compensationType === "string" &&
      component.compensationType.toLowerCase() === "salary",
  );
  if (salaryComponents.length !== 1) return null;
  const component = salaryComponents[0];
  if (!isRecord(component)) return null;
  const minimum =
    component.minValue === null || component.minValue === undefined ? null : component.minValue;
  const maximum =
    component.maxValue === null || component.maxValue === undefined ? null : component.maxValue;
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
    typeof component.currencyCode === "string" && /^[a-z]{3}$/i.test(component.currencyCode.trim())
      ? component.currencyCode.trim().toUpperCase()
      : null;

  return {
    minimum,
    maximum,
    currency,
    interval: compensationInterval(component.interval),
  };
}

function compensationText(value: unknown): string | null {
  if (!isRecord(value)) return null;
  return (
    optionalString(value, "scrapeableCompensationSalarySummary")?.trim() ??
    optionalString(value, "compensationTierSummary")?.trim() ??
    null
  );
}

function locationPart(record: Record<string, unknown> | null, key: string): string | null {
  if (record === null) return null;
  return optionalString(record, key)?.trim() ?? null;
}

function primaryAddress(job: Record<string, unknown>): Record<string, unknown> | null {
  if (job.address === undefined || job.address === null) return null;
  if (!isRecord(job.address)) throw new InvalidAdapterPayloadError();
  const postalAddress = job.address.postalAddress;
  if (postalAddress === undefined || postalAddress === null) return null;
  if (!isRecord(postalAddress)) throw new InvalidAdapterPayloadError();
  return postalAddress;
}

function locations(job: Record<string, unknown>): ScrapedJob["locations"] {
  const primaryLabel = decodeEntitiesOnce(requiredString(job, "location")).trim();
  const address = primaryAddress(job);
  const result: ScrapedJob["locations"] = [
    {
      label: primaryLabel,
      city: locationPart(address, "addressLocality"),
      region: locationPart(address, "addressRegion"),
      country: locationPart(address, "addressCountry"),
    },
  ];
  const secondary = job.secondaryLocations ?? [];
  if (!Array.isArray(secondary)) throw new InvalidAdapterPayloadError();
  for (const value of secondary) {
    if (!isRecord(value)) throw new InvalidAdapterPayloadError();
    const secondaryAddressValue = value.address;
    if (
      secondaryAddressValue !== undefined &&
      secondaryAddressValue !== null &&
      !isRecord(secondaryAddressValue)
    ) {
      throw new InvalidAdapterPayloadError();
    }
    const secondaryAddress = isRecord(secondaryAddressValue) ? secondaryAddressValue : null;
    result.push({
      label: decodeEntitiesOnce(requiredString(value, "location")).trim(),
      city: locationPart(secondaryAddress, "addressLocality"),
      region: locationPart(secondaryAddress, "addressRegion"),
      country: locationPart(secondaryAddress, "addressCountry"),
    });
  }

  return [...new Map(result.map((location) => [location.label.toLowerCase(), location])).values()];
}

function remoteStatus(job: Record<string, unknown>): ScrapedJob["remoteStatus"] {
  if (typeof job.workplaceType === "string") {
    switch (job.workplaceType.trim().toLowerCase()) {
      case "remote":
        return "remote";
      case "hybrid":
        return "hybrid";
      case "onsite":
      case "on-site":
        return "onsite";
    }
  }
  return job.isRemote === true ? "remote" : "unknown";
}

function jobIdentifier(job: Record<string, unknown>, jobUrl: string): string {
  for (const key of ["id", "jobPostingId", "jobId"]) {
    const value = job[key];
    if (typeof value === "string" && value.trim() !== "") return value;
    if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  }
  const segment = new URL(jobUrl).pathname.split("/").filter(Boolean).at(-1);
  if (segment === undefined) throw new InvalidAdapterPayloadError();
  const decoded = decodeURIComponent(segment).trim();
  if (decoded === "") throw new InvalidAdapterPayloadError();
  return decoded;
}

function mapJob(value: unknown): ScrapedJob {
  if (!isRecord(value)) throw new InvalidAdapterPayloadError();
  const jobUrl = httpsUrl(requiredString(value, "jobUrl"));
  const applyUrlValue = optionalString(value, "applyUrl");
  const applyUrl = applyUrlValue === null ? null : httpsUrl(applyUrlValue);
  const descriptionPlain = requiredString(value, "descriptionPlain");
  const sourceDescriptionHtml = optionalString(value, "descriptionHtml");
  const descriptionHtml = [
    sourceDescriptionHtml ?? `<p>${escapeHtml(descriptionPlain)}</p>`,
    ...(applyUrl === null
      ? []
      : [`<p><a href="${escapeHtml(applyUrl)}">Apply for this job</a></p>`]),
  ].join("");
  const postedAt = optionalString(value, "publishedAt");

  return {
    sourceJobId: jobIdentifier(value, jobUrl),
    canonicalUrl: jobUrl,
    title: decodeEntitiesOnce(requiredString(value, "title")).trim(),
    locations: locations(value),
    remoteStatus: remoteStatus(value),
    compensation: salaryCompensation(value.compensation),
    compensationText: compensationText(value.compensation),
    descriptionHtml,
    descriptionText: descriptionPlain.trim() || htmlToPlainText(descriptionHtml),
    sourcePostedAt: isoTimestamp(postedAt),
    sourceUpdatedAt: null,
    sourceValidThrough: null,
  };
}

function mapPayload(payload: unknown): ScrapedJob[] {
  if (!isRecord(payload) || payload.apiVersion !== "1" || !Array.isArray(payload.jobs)) {
    throw new InvalidAdapterPayloadError();
  }
  return payload.jobs.map(mapJob);
}

export function createAshbyAdapter(fetch: SafeFetch): SourceAdapter {
  return {
    adapterType: ADAPTER_TYPE,
    version: ADAPTER_VERSION,
    async detect(input): Promise<AdapterDetection | null> {
      const board = pathIdentifier(input.url, HOSTNAME);
      return board === null
        ? null
        : {
            adapterType: ADAPTER_TYPE,
            confidence: "high",
            adapterConfig: { board },
          };
    },
    async scrape(source, context) {
      return scrapeJsonEndpoint({
        fetch,
        source,
        ...(context?.signal ? { signal: context.signal } : {}),
        adapterVersion: ADAPTER_VERSION,
        endpoint: () =>
          `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(configIdentifier(source, "board", HOSTNAME))}?includeCompensation=true`,
        mapPayload,
      });
    },
  };
}
