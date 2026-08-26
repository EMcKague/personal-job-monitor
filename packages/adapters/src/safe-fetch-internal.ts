import { isIP, type LookupFunction } from "node:net";
import {
  Agent,
  fetch as undiciFetch,
  type Dispatcher,
  type RequestInit as UndiciRequestInit,
} from "undici";
import { validatePublicHttpsUrl, type ResolveHost, type ValidatedUrl } from "@job-monitor/core";

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CREDENTIAL_HEADERS = ["authorization", "cookie", "cookie2", "proxy-authorization"];
const ALLOWED_REQUEST_HEADERS = new Set(["accept", "accept-language", "user-agent"]);

export type SafeFetchTestRequest = (
  url: string,
  init: RequestInit,
  dispatcher: Dispatcher,
) => Promise<Response>;

export type SafeFetchTestDependencies = {
  resolve: ResolveHost;
  createDispatcher(validated: ValidatedUrl): Dispatcher;
  request: SafeFetchTestRequest;
  scheduleTimeout?: (callback: () => void, delay: number) => unknown;
  cancelTimeout?: (handle: unknown) => void;
};

export type PinnedConnectOptions = {
  lookup: LookupFunction;
  servername?: string;
};

type SafeFetchEngine = (url: string, init?: RequestInit) => Promise<Response>;

class BufferedSafeResponse extends Response {
  readonly #finalUrl: string;
  readonly #wasRedirected: boolean;

  constructor(
    body: BodyInit | null,
    init: ResponseInit,
    metadata: { finalUrl: string; redirected: boolean },
  ) {
    super(body, init);
    this.#finalUrl = metadata.finalUrl;
    this.#wasRedirected = metadata.redirected;
  }

  override get url(): string {
    return this.#finalUrl;
  }

  override get redirected(): boolean {
    return this.#wasRedirected;
  }
}

function literalHostname(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

export function createPinnedConnectOptions(validated: ValidatedUrl): PinnedConnectOptions {
  const address = validated.addresses[0];
  const family = address === undefined ? 0 : isIP(address);
  if (address === undefined || family === 0 || validated.addresses.length !== 1) {
    throw new Error("one validated address is required");
  }

  const lookup: LookupFunction = (_hostname, options, callback) => {
    if (options.all) {
      callback(null, [{ address, family }]);
      return;
    }
    callback(null, address, family);
  };
  const hostname = literalHostname(validated.hostname);

  return {
    lookup,
    ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
  };
}

function createProductionPinnedDispatcher(validated: ValidatedUrl): Dispatcher {
  return new Agent({ connect: createPinnedConnectOptions(validated) });
}

const productionUndiciRequest: SafeFetchTestRequest = async (url, init, dispatcher) =>
  (await undiciFetch(url, {
    credentials: init.credentials,
    dispatcher,
    headers: init.headers,
    method: init.method,
    redirect: init.redirect,
    referrer: init.referrer,
    referrerPolicy: init.referrerPolicy,
    signal: init.signal,
  } as UndiciRequestInit)) as unknown as Response;

async function cancelResponseBody(response: Response, reason?: unknown): Promise<void> {
  try {
    await response.body?.cancel(reason);
  } catch {
    // Cancellation is best-effort; the dispatcher is closed in the caller's finally block.
  }
}

async function closeDispatcher(dispatcher: Dispatcher): Promise<void> {
  try {
    await dispatcher.close();
  } catch (error) {
    await dispatcher.destroy(error instanceof Error ? error : null).catch(() => undefined);
  }
}

function assertedContentLength(response: Response): number | null {
  const header = response.headers.get("content-length");
  if (header === null || !/^\d+$/.test(header)) return null;
  const length = Number(header);
  return Number.isSafeInteger(length) ? length : Number.POSITIVE_INFINITY;
}

async function bufferResponse(
  response: Response,
  signal: AbortSignal,
): Promise<ArrayBuffer | null> {
  const advertisedLength = assertedContentLength(response);
  if (advertisedLength !== null && advertisedLength > MAX_RESPONSE_BYTES) {
    await cancelResponseBody(response, new Error("response size limit exceeded"));
    throw new Error("response exceeds 10 MiB limit");
  }
  if (response.body === null) return null;

  const reader = response.body.getReader();
  const cancelForAbort = () => {
    void reader.cancel(signal.reason).catch(() => undefined);
  };
  if (signal.aborted) cancelForAbort();
  else signal.addEventListener("abort", cancelForAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (signal.aborted) throw signal.reason;
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel(new Error("response size limit exceeded")).catch(() => undefined);
        throw new Error("response exceeds 10 MiB limit");
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", cancelForAbort);
  }

  if (total === 0) return null;
  const buffer = new ArrayBuffer(total);
  const body = new Uint8Array(buffer);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return buffer;
}

function validateRequestInit(init: RequestInit): Headers {
  const method = (init.method ?? "GET").toUpperCase();
  if (method !== "GET") throw new Error("GET requests only");
  if (init.body !== undefined && init.body !== null) {
    throw new Error("request bodies are not allowed");
  }
  const headers = new Headers(init.headers);
  if (CREDENTIAL_HEADERS.some((name) => headers.has(name))) {
    throw new Error("credential headers are not allowed");
  }
  if ([...headers.keys()].some((name) => !ALLOWED_REQUEST_HEADERS.has(name))) {
    throw new Error("request header is not allowed");
  }
  return headers;
}

function outboundRequestInit(headers: Headers, signal: AbortSignal): RequestInit {
  return {
    credentials: "omit",
    headers,
    method: "GET",
    redirect: "manual",
    referrer: "",
    referrerPolicy: "no-referrer",
    signal,
  };
}

function linkAbortSignal(
  source: AbortSignal | null | undefined,
  target: AbortController,
): () => void {
  if (!source) return () => undefined;
  const abort = () => target.abort(source.reason);
  if (source.aborted) {
    abort();
    return () => undefined;
  }
  source.addEventListener("abort", abort, { once: true });
  return () => source.removeEventListener("abort", abort);
}

function redirectTarget(response: Response, currentUrl: URL): string | null {
  if (!REDIRECT_STATUSES.has(response.status)) return null;
  const location = response.headers.get("location");
  if (location === null) return null;
  try {
    return new URL(location, currentUrl).toString();
  } catch {
    throw new Error("invalid redirect location");
  }
}

function bufferedResponse(
  response: Response,
  body: ArrayBuffer | null,
  finalUrl: string,
  redirected: boolean,
): Response {
  const headers = new Headers(response.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  return new BufferedSafeResponse(
    body,
    {
      status: response.status,
      statusText: response.statusText,
      headers,
    },
    { finalUrl, redirected },
  );
}

function createSafeFetchEngine(deps: SafeFetchTestDependencies): SafeFetchEngine {
  const scheduleTimeout =
    deps.scheduleTimeout ?? ((callback, delay) => setTimeout(callback, delay));
  const cancelTimeout = deps.cancelTimeout ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));

  return async (input, init = {}) => {
    const headers = validateRequestInit(init);
    let currentUrl = input;
    let redirects = 0;

    while (true) {
      const controller = new AbortController();
      const unlinkAbortSignal = linkAbortSignal(init.signal, controller);
      let rejectForAbort: ((reason?: unknown) => void) | undefined;
      const aborted = new Promise<never>((_resolve, reject) => {
        rejectForAbort = reject;
      });
      const rejectOnAbort = () => rejectForAbort?.(controller.signal.reason);
      controller.signal.addEventListener("abort", rejectOnAbort, { once: true });
      if (controller.signal.aborted) rejectOnAbort();
      let timedOut = false;
      const timeoutHandle = scheduleTimeout(() => {
        timedOut = true;
        controller.abort(new DOMException("network timeout", "TimeoutError"));
      }, DEFAULT_TIMEOUT_MS);
      let dispatcher: Dispatcher | null = null;

      try {
        const hop = async (): Promise<{ nextUrl: string } | { response: Response }> => {
          const validated = await validatePublicHttpsUrl(currentUrl, deps.resolve);
          if (controller.signal.aborted) throw controller.signal.reason;
          const address = validated.addresses[0];
          if (address === undefined) throw new Error("hostname did not resolve");
          const pinned: ValidatedUrl = { ...validated, addresses: [address] };
          dispatcher = deps.createDispatcher(pinned);
          const response = await deps.request(
            pinned.url.toString(),
            outboundRequestInit(headers, controller.signal),
            dispatcher,
          );
          if (controller.signal.aborted) {
            await cancelResponseBody(response, controller.signal.reason);
            throw controller.signal.reason;
          }
          let nextUrl: string | null;
          try {
            nextUrl = redirectTarget(response, pinned.url);
          } catch (error) {
            await cancelResponseBody(response, error);
            throw error;
          }
          if (nextUrl !== null) {
            await cancelResponseBody(response);
            if (redirects >= MAX_REDIRECTS) throw new Error("too many redirects");
            return { nextUrl };
          }

          const body = await bufferResponse(response, controller.signal);
          return {
            response: bufferedResponse(response, body, pinned.url.toString(), redirects > 0),
          };
        };

        const outcome = await Promise.race([hop(), aborted]);
        if ("nextUrl" in outcome) {
          redirects += 1;
          currentUrl = outcome.nextUrl;
          continue;
        }
        return outcome.response;
      } catch (error) {
        if (timedOut) throw new Error("network timeout");
        throw error;
      } finally {
        cancelTimeout(timeoutHandle);
        controller.signal.removeEventListener("abort", rejectOnAbort);
        unlinkAbortSignal();
        if (dispatcher !== null) await closeDispatcher(dispatcher);
      }
    }
  };
}

export function createProductionSafeFetch(resolve: ResolveHost): SafeFetchEngine {
  return createSafeFetchEngine({
    resolve,
    createDispatcher: createProductionPinnedDispatcher,
    request: productionUndiciRequest,
  });
}

export function createSafeFetchForTesting(deps: SafeFetchTestDependencies): SafeFetchEngine {
  return createSafeFetchEngine(deps);
}
