import { lookup } from "node:dns/promises";
import { createSafeFetch, type SafeFetch } from "@job-monitor/adapters";
import type { ResolveHost } from "@job-monitor/core";
import type { BrowserContext, Request, Route } from "playwright";

const CREDENTIAL_HEADERS = new Set(["authorization", "cookie", "cookie2", "proxy-authorization"]);
const FORWARDED_HEADERS = new Set(["accept", "accept-language", "user-agent"]);
const BROWSER_CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "base-uri 'none'",
  "connect-src https:",
  "font-src https:",
  "form-action 'none'",
  "frame-src https:",
  "img-src https: data:",
  "manifest-src https:",
  "media-src https:",
  "object-src 'none'",
  "script-src https: 'unsafe-inline' 'unsafe-eval'",
  "style-src https: 'unsafe-inline'",
  "worker-src 'none'",
].join("; ");

const resolvePublicHost: ResolveHost = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map(({ address }) => address);

function isAllowedDataImage(request: Request): boolean {
  if (request.resourceType() !== "image") return false;
  try {
    return new URL(request.url()).protocol === "data:";
  } catch {
    return false;
  }
}

function validateHttpsSyntax(input: string): URL {
  const url = new URL(input);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("HTTPS URL required");
  }
  return url;
}

function isPublicPolicyError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return /public address|HTTPS URL|required|hostname did not resolve|resolved address/i.test(
    message,
  );
}

async function browserRequestHeaders(request: Request): Promise<Headers | null> {
  if (request.method().toUpperCase() !== "GET" || request.postData() !== null) return null;
  const incoming = new Headers(await request.allHeaders());
  if ([...CREDENTIAL_HEADERS].some((name) => incoming.has(name))) return null;
  const forwarded = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const value = incoming.get(name);
    if (value !== null) forwarded.set(name, value);
  }
  return forwarded;
}

function responseHeaders(response: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie" && name !== "set-cookie2") headers[name] = value;
  });
  headers["content-security-policy"] = BROWSER_CONTENT_SECURITY_POLICY;
  return headers;
}

async function fulfillBuffered(
  route: Route,
  requestUrl: string,
  response: Response,
): Promise<void> {
  if (response.redirected && response.url !== "" && response.url !== requestUrl) {
    await route.fulfill({
      status: 302,
      headers: { location: response.url },
      body: "",
    });
    return;
  }
  await route.fulfill({
    status: response.status,
    headers: responseHeaders(response),
    body: Buffer.from(await response.arrayBuffer()),
  });
}

export type ProductionBrowserRequestPolicy = {
  readonly violated: boolean;
  validateNavigation(input: string): Promise<void>;
  install(context: BrowserContext, signal: AbortSignal): Promise<void>;
};

class PublicHttpsBrowserRequestPolicy implements ProductionBrowserRequestPolicy {
  #violated = false;
  readonly #fetch: SafeFetch;

  constructor() {
    this.#fetch = createSafeFetch({ resolve: resolvePublicHost });
  }

  get violated(): boolean {
    return this.#violated;
  }

  async validateNavigation(input: string): Promise<void> {
    try {
      validateHttpsSyntax(input);
    } catch (error) {
      this.#violated = true;
      throw error;
    }
  }

  async #deny(route: Route): Promise<void> {
    this.#violated = true;
    await route.abort("blockedbyclient");
  }

  async #handle(route: Route, signal: AbortSignal): Promise<void> {
    const request = route.request();
    if (isAllowedDataImage(request)) {
      await route.continue();
      return;
    }

    let url: URL;
    try {
      url = validateHttpsSyntax(request.url());
    } catch {
      await this.#deny(route);
      return;
    }
    const headers = await browserRequestHeaders(request);
    if (headers === null) {
      await this.#deny(route);
      return;
    }

    try {
      const response = await this.#fetch(url.toString(), {
        headers: Object.fromEntries(headers.entries()),
        signal,
      });
      await fulfillBuffered(route, url.toString(), response);
    } catch (error) {
      if (isPublicPolicyError(error)) this.#violated = true;
      await route.abort(this.#violated ? "blockedbyclient" : "failed");
    }
  }

  async install(context: BrowserContext, signal: AbortSignal): Promise<void> {
    await context.route("**/*", async (route) => this.#handle(route, signal));
    await context.routeWebSocket("**/*", async (webSocket) => {
      await webSocket.close({ code: 1008, reason: "WebSockets are disabled" });
    });
  }
}

export function createProductionRequestPolicy(): ProductionBrowserRequestPolicy {
  return new PublicHttpsBrowserRequestPolicy();
}
