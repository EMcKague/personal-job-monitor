import { isIP } from "node:net";
import { request as httpsRequest } from "node:https";
import type { SafeFetch } from "@job-monitor/adapters";
import type { ResolveHost } from "@job-monitor/core";

const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1"]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

class FixtureResponse extends Response {
  constructor(
    body: BodyInit | null,
    init: ResponseInit,
    readonly fixtureUrl: string,
    readonly fixtureRedirected: boolean,
  ) {
    super(body, init);
  }

  override get url(): string {
    return this.fixtureUrl;
  }

  override get redirected(): boolean {
    return this.fixtureRedirected;
  }
}

function responseHeaders(headers: Record<string, string | string[] | undefined>): Headers {
  const result = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    if (Array.isArray(value)) {
      for (const item of value) result.append(name, item);
    } else if (value !== undefined) {
      result.set(name, value);
    }
  }
  return result;
}

async function fixtureRequest(
  url: URL,
  address: string,
  headers: Headers,
  signal: AbortSignal | null | undefined,
): Promise<Response> {
  return await new Promise<Response>((resolve, reject) => {
    const request = httpsRequest(
      {
        hostname: address,
        port: url.port === "" ? 443 : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: { ...Object.fromEntries(headers.entries()), host: url.host },
        rejectUnauthorized: false,
        ...(isIP(url.hostname) === 0 ? { servername: url.hostname } : {}),
      },
      (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on("data", (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        incoming.on("end", () => {
          resolve(
            new Response(Buffer.concat(chunks), {
              status: incoming.statusCode ?? 500,
              headers: responseHeaders(incoming.headers),
            }),
          );
        });
      },
    );
    const abort = () => request.destroy(signal?.reason as Error | undefined);
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    request.once("error", reject);
    request.once("close", () => signal?.removeEventListener("abort", abort));
    request.end();
  });
}

/** Explicit local-only transport for rendered fixture tests; excluded from production TypeScript. */
export function createLoopbackFixtureSafeFetch(resolve: ResolveHost): SafeFetch {
  return async (input, init = {}) => {
    const headers = new Headers(init.headers);
    let current = new URL(input);
    let redirects = 0;
    while (true) {
      if (current.protocol !== "https:" || current.username || current.password) {
        throw new Error("HTTPS URL required");
      }
      const addresses = await resolve(current.hostname);
      if (addresses.length === 0 || addresses.some((address) => !LOOPBACK_ADDRESSES.has(address))) {
        throw new Error("non-public address");
      }
      const response = await fixtureRequest(current, addresses[0]!, headers, init.signal);
      const location = response.headers.get("location");
      if (REDIRECT_STATUSES.has(response.status) && location !== null) {
        if (redirects >= 5) throw new Error("too many redirects");
        redirects += 1;
        current = new URL(location, current);
        continue;
      }
      return new FixtureResponse(
        await response.arrayBuffer(),
        { status: response.status, statusText: response.statusText, headers: response.headers },
        current.toString(),
        redirects > 0,
      );
    }
  };
}
