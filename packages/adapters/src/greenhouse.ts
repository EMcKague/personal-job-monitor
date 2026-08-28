import type { ScrapedJob, SourceConfig } from "@job-monitor/core";
import {
  decodeEntitiesOnce,
  htmlToPlainText,
  httpsUrl,
  InvalidAdapterPayloadError,
  isRecord,
  isoTimestamp,
  pathIdentifier,
  requiredString,
  scrapeJsonEndpoint,
} from "./adapter-utils";
import type { SafeFetch } from "./safe-fetch";
import type { AdapterDetection, SourceAdapter } from "./types";

const ADAPTER_TYPE = "greenhouse";
const ADAPTER_VERSION = "greenhouse-v1";
const BOARD_HOSTS = ["boards.greenhouse.io", "job-boards.greenhouse.io"] as const;

function boardToken(input: string): string | null {
  for (const hostname of BOARD_HOSTS) {
    const token = pathIdentifier(input, hostname);
    if (token !== null) return token;
  }
  return null;
}

function sourceBoardToken(source: SourceConfig): string {
  const configured = source.adapterConfig.boardToken;
  if (typeof configured === "string" && configured.trim() !== "") return configured.trim();
  const detected = boardToken(source.url);
  if (detected === null) throw new InvalidAdapterPayloadError();
  return detected;
}

function sourceJobId(value: unknown): string {
  if (typeof value === "string" && value.trim() !== "") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  throw new InvalidAdapterPayloadError();
}

function mapJob(value: unknown): ScrapedJob {
  if (!isRecord(value) || !isRecord(value.location)) throw new InvalidAdapterPayloadError();
  const locationLabel = decodeEntitiesOnce(requiredString(value.location, "name")).trim();
  const descriptionHtml = decodeEntitiesOnce(requiredString(value, "content"));

  return {
    sourceJobId: sourceJobId(value.id),
    canonicalUrl: httpsUrl(requiredString(value, "absolute_url")),
    title: decodeEntitiesOnce(requiredString(value, "title")).trim(),
    locations:
      locationLabel === ""
        ? []
        : [
            {
              label: locationLabel,
              city: null,
              region: null,
              country: null,
            },
          ],
    remoteStatus: /\bremote\b/i.test(locationLabel) ? "remote" : "unknown",
    compensation: null,
    compensationText: null,
    descriptionHtml,
    descriptionText: htmlToPlainText(descriptionHtml),
    sourcePostedAt: null,
    sourceUpdatedAt: isoTimestamp(requiredString(value, "updated_at")),
    sourceValidThrough: null,
  };
}

function mapPayload(payload: unknown): ScrapedJob[] {
  if (
    !isRecord(payload) ||
    !Array.isArray(payload.jobs) ||
    !isRecord(payload.meta) ||
    !Number.isSafeInteger(payload.meta.total) ||
    payload.meta.total !== payload.jobs.length
  ) {
    throw new InvalidAdapterPayloadError();
  }
  return payload.jobs.map(mapJob);
}

export function createGreenhouseAdapter(fetch: SafeFetch): SourceAdapter {
  return {
    adapterType: ADAPTER_TYPE,
    version: ADAPTER_VERSION,
    async detect(input): Promise<AdapterDetection | null> {
      const token = boardToken(input.url);
      return token === null
        ? null
        : {
            adapterType: ADAPTER_TYPE,
            confidence: "high",
            adapterConfig: { boardToken: token },
          };
    },
    async scrape(source, context) {
      return scrapeJsonEndpoint({
        fetch,
        source,
        ...(context?.signal ? { signal: context.signal } : {}),
        adapterVersion: ADAPTER_VERSION,
        endpoint: () =>
          `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(sourceBoardToken(source))}/jobs?content=true`,
        mapPayload,
      });
    },
  };
}
