import { parseScraperEnv } from "@job-monitor/config";
import {
  BrowserAssignmentsSchema,
  BrowserCompleteRequestSchema,
  BrowserCompleteResponseSchema,
  BrowserIngestRequestSchema,
  BrowserIngestResponseSchema,
  BrowserSourcesRequestSchema,
  type BrowserAssignments,
  type BrowserCompleteRequest,
  type BrowserCompleteResponse,
  type BrowserIngestRequest,
  type BrowserIngestResponse,
} from "@job-monitor/core";

const API_TIMEOUT_MS = 30_000;
const ERROR_EXCERPT_LIMIT = 500;

type TimerHandle = unknown;

export type ScraperApiClientDependencies = {
  fetch?: typeof globalThis.fetch;
  setTimeout?: (callback: () => void, delayMs: number) => TimerHandle;
  clearTimeout?: (handle: TimerHandle) => void;
};

export type ScraperApiRequestOptions = Readonly<{ signal?: AbortSignal }>;

export interface ScraperApiClient {
  createRun(
    input: {
      trigger: "schedule" | "manual";
      requestedSourceId?: string;
    },
    options?: ScraperApiRequestOptions,
  ): Promise<BrowserAssignments>;
  ingest(
    input: BrowserIngestRequest,
    options?: ScraperApiRequestOptions,
  ): Promise<BrowserIngestResponse>;
  complete(
    input: BrowserCompleteRequest,
    options?: ScraperApiRequestOptions,
  ): Promise<BrowserCompleteResponse>;
}

export class ScraperApiError extends Error {
  readonly status: number;
  readonly excerpt: string;

  constructor(status: number, excerpt: string) {
    super(
      `Scraper API request failed with status ${status}${excerpt === "" ? "" : `: ${excerpt}`}`,
    );
    this.name = "ScraperApiError";
    this.status = status;
    this.excerpt = excerpt;
  }
}

type ResponseSchema<T> = {
  safeParse(input: unknown): { success: true; data: T } | { success: false };
};

function sanitizedExcerpt(value: string, secret: string): string {
  return value.split(secret).join("[REDACTED]").slice(0, ERROR_EXCERPT_LIMIT);
}

export function createScraperApiClient(
  inputEnv: NodeJS.ProcessEnv,
  dependencies: ScraperApiClientDependencies = {},
): ScraperApiClient {
  const env = parseScraperEnv(inputEnv);
  const fetchRequest = dependencies.fetch ?? globalThis.fetch;
  const startTimer =
    dependencies.setTimeout ??
    ((callback: () => void, delayMs: number): ReturnType<typeof setTimeout> =>
      setTimeout(callback, delayMs));
  const stopTimer =
    dependencies.clearTimeout ??
    ((handle: TimerHandle): void => clearTimeout(handle as ReturnType<typeof setTimeout>));

  const request = async <T>(
    path: string,
    body: unknown,
    schema: ResponseSchema<T>,
    options: ScraperApiRequestOptions,
  ): Promise<T> => {
    const url = new URL(path, env.APP_URL);
    if (url.protocol !== "https:") throw new Error("HTTPS APP_URL required");

    const controller = new AbortController();
    const abortFromCaller = (): void => controller.abort(options.signal?.reason);
    if (options.signal?.aborted) abortFromCaller();
    else options.signal?.addEventListener("abort", abortFromCaller, { once: true });
    let timedOut = false;
    const timer = startTimer(() => {
      timedOut = true;
      controller.abort();
    }, API_TIMEOUT_MS);

    try {
      let response: Response;
      try {
        response = await fetchRequest(url, {
          method: "POST",
          headers: {
            authorization: `Bearer ${env.SCRAPER_INGEST_SECRET}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch {
        if (timedOut) throw new Error("Scraper API request timed out after 30000ms");
        throw new Error("Scraper API request failed");
      }

      if (!response.ok) {
        let responseText = "";
        try {
          responseText = await response.text();
        } catch {
          if (timedOut) throw new Error("Scraper API request timed out after 30000ms");
          // A missing error body does not replace the useful HTTP status.
        }
        if (timedOut) throw new Error("Scraper API request timed out after 30000ms");
        throw new ScraperApiError(
          response.status,
          sanitizedExcerpt(responseText, env.SCRAPER_INGEST_SECRET),
        );
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        if (timedOut) throw new Error("Scraper API request timed out after 30000ms");
        throw new Error("Scraper API response validation failed");
      }
      if (timedOut) throw new Error("Scraper API request timed out after 30000ms");
      const parsed = schema.safeParse(payload);
      if (!parsed.success) throw new Error("Scraper API response validation failed");
      return parsed.data;
    } finally {
      stopTimer(timer);
      options.signal?.removeEventListener("abort", abortFromCaller);
    }
  };

  return {
    createRun(input, options = {}) {
      const body = BrowserSourcesRequestSchema.parse(input);
      return request("/api/internal/scraper/sources", body, BrowserAssignmentsSchema, options);
    },
    ingest(input, options = {}) {
      const body = BrowserIngestRequestSchema.parse(input);
      return request("/api/internal/scraper/ingest", body, BrowserIngestResponseSchema, options);
    },
    complete(input, options = {}) {
      const body = BrowserCompleteRequestSchema.parse(input);
      return request(
        "/api/internal/scraper/complete",
        body,
        BrowserCompleteResponseSchema,
        options,
      );
    },
  };
}
