import {
  ScrapeResultSchema,
  ScrapedJobSchema,
  type Diagnostic,
  type ScrapedJob,
  type ScrapeResult,
  type SourceConfig,
} from "@job-monitor/core";
import { decodeHTML } from "entities";
import type { SafeFetch } from "./safe-fetch";

export class InvalidAdapterPayloadError extends Error {
  constructor() {
    super("invalid adapter payload");
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function requiredString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.trim() === "") throw new InvalidAdapterPayloadError();
  return value;
}

export function optionalString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new InvalidAdapterPayloadError();
  return value;
}

export function decodeEntitiesOnce(value: string): string {
  return decodeHTML(value);
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function htmlToPlainText(value: string): string {
  const withoutTags = value
    .replace(/<\s*br\s*\/?>/gi, " ")
    .replace(/<\/(?:p|div|li|ul|ol|h[1-6])\s*>/gi, " ")
    .replace(/<[^>]*>/g, " ");
  return decodeEntitiesOnce(withoutTags).replace(/\s+/g, " ").trim();
}

export function isoTimestamp(value: string | null): string | null {
  if (value === null) return null;
  const timestamp = new Date(value);
  if (Number.isNaN(timestamp.valueOf())) throw new InvalidAdapterPayloadError();
  return timestamp.toISOString();
}

export function httpsUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new InvalidAdapterPayloadError();
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new InvalidAdapterPayloadError();
  }
  return url.toString();
}

export function pathIdentifier(input: string, hostname: string): string | null {
  try {
    const url = new URL(input);
    if (url.protocol !== "https:" || url.hostname !== hostname || url.username || url.password) {
      return null;
    }
    const segment = url.pathname.split("/").filter(Boolean)[0];
    if (segment === undefined) return null;
    const decoded = decodeURIComponent(segment).trim();
    return decoded === "" ? null : decoded;
  } catch {
    return null;
  }
}

export function configIdentifier(source: SourceConfig, key: string, hostname: string): string {
  const configured = source.adapterConfig[key];
  if (typeof configured === "string" && configured.trim() !== "") return configured.trim();
  const detected = pathIdentifier(source.url, hostname);
  if (detected === null) throw new InvalidAdapterPayloadError();
  return detected;
}

function result(
  source: SourceConfig,
  adapterVersion: string,
  startedAt: string,
  input: {
    complete: boolean;
    emptyResultConfirmed: boolean;
    jobs: ScrapedJob[];
    diagnostics: Diagnostic[];
  },
): ScrapeResult {
  return ScrapeResultSchema.parse({
    sourceId: source.id,
    adapterVersion,
    startedAt,
    finishedAt: new Date().toISOString(),
    ...input,
  });
}

function failureDiagnostic(error: unknown): Diagnostic {
  const message = error instanceof Error ? error.message : "";
  if (message === "network timeout") {
    return { category: "network_timeout", message: "The ATS request timed out.", retryable: true };
  }
  if (
    message === "non-public address" ||
    message === "HTTPS URL required" ||
    message === "invalid resolved address" ||
    message === "hostname did not resolve"
  ) {
    return {
      category: "policy_disallowed",
      message: "The ATS destination did not pass the public HTTPS policy.",
      retryable: false,
    };
  }
  if (error instanceof InvalidAdapterPayloadError || message === "response exceeds 10 MiB limit") {
    return {
      category: "payload_invalid",
      message: "The ATS returned an invalid or oversized payload.",
      retryable: false,
    };
  }
  return {
    category: "unexpected_error",
    message: "The ATS request failed unexpectedly.",
    retryable: true,
  };
}

export async function scrapeJsonEndpoint(input: {
  fetch: SafeFetch;
  source: SourceConfig;
  adapterVersion: string;
  endpoint: string | (() => string);
  mapPayload(payload: unknown): ScrapedJob[];
  signal?: AbortSignal;
}): Promise<ScrapeResult> {
  const startedAt = new Date().toISOString();
  try {
    const endpoint = typeof input.endpoint === "function" ? input.endpoint() : input.endpoint;
    const response = await input.fetch(endpoint, {
      headers: { accept: "application/json" },
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (!response.ok) {
      const rateLimited = response.status === 429;
      return result(input.source, input.adapterVersion, startedAt, {
        complete: false,
        emptyResultConfirmed: false,
        jobs: [],
        diagnostics: [
          {
            category: rateLimited ? "rate_limited" : "http_error",
            message: `The ATS returned HTTP ${response.status}.`,
            retryable: rateLimited || response.status === 408 || response.status >= 500,
          },
        ],
      });
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new InvalidAdapterPayloadError();
    }
    let jobs: ScrapedJob[];
    try {
      jobs = input.mapPayload(payload).map((job) => ScrapedJobSchema.parse(job));
    } catch {
      throw new InvalidAdapterPayloadError();
    }
    return result(input.source, input.adapterVersion, startedAt, {
      complete: true,
      emptyResultConfirmed: jobs.length === 0,
      jobs,
      diagnostics: [],
    });
  } catch (error) {
    return result(input.source, input.adapterVersion, startedAt, {
      complete: false,
      emptyResultConfirmed: false,
      jobs: [],
      diagnostics: [failureDiagnostic(error)],
    });
  }
}
