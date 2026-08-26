import type { ResolveHost } from "@job-monitor/core";
import { createProductionSafeFetch } from "./safe-fetch-internal";

/** Caller-controlled fields accepted by the public, credential-free ATS HTTP port. */
export type SafeFetchInit = Readonly<{
  headers?: HeadersInit;
  signal?: AbortSignal | null;
}>;

export type SafeFetch = (url: string, init?: SafeFetchInit) => Promise<Response>;

export type SafeFetchOptions = {
  resolve: ResolveHost;
};

/**
 * Creates the production safe-fetch boundary. Socket pinning and the Undici request path are
 * deliberately internal and cannot be replaced by callers.
 */
export function createSafeFetch(options: SafeFetchOptions): SafeFetch {
  const safeFetch = createProductionSafeFetch(options.resolve);
  return (url, init) => safeFetch(url, init);
}
