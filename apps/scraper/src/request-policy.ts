import { lookup } from "node:dns/promises";
import { validatePublicHttpsUrl, type ResolveHost, type ValidatedUrl } from "@job-monitor/core";
import type { BrowserContext, Request } from "playwright";

export const resolveHost: ResolveHost = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map(({ address }) => address);

type BrowserRequestPolicyOptions = {
  resolve: ResolveHost;
  allowTestLoopback: boolean;
};

const TEST_LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1"]);

async function validateTestLoopbackUrl(input: string, resolve: ResolveHost): Promise<ValidatedUrl> {
  const url = new URL(input);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("HTTPS URL required");
  }
  const addresses = await resolve(url.hostname);
  if (
    addresses.length === 0 ||
    addresses.some((address) => !TEST_LOOPBACK_ADDRESSES.has(address))
  ) {
    throw new Error("non-public address");
  }
  return { url, hostname: url.hostname, addresses };
}

async function validateDestination(
  input: string,
  options: BrowserRequestPolicyOptions,
): Promise<ValidatedUrl> {
  try {
    return await validatePublicHttpsUrl(input, options.resolve);
  } catch (error) {
    if (!options.allowTestLoopback) throw error;
    return validateTestLoopbackUrl(input, options.resolve);
  }
}

function isAllowedDataImage(request: Request): boolean {
  if (request.resourceType() !== "image") return false;
  try {
    return new URL(request.url()).protocol === "data:";
  } catch {
    return false;
  }
}

export class BrowserRequestPolicy {
  #violated = false;

  constructor(private readonly options: BrowserRequestPolicyOptions) {}

  get violated(): boolean {
    return this.#violated;
  }

  async validateNavigation(input: string): Promise<ValidatedUrl> {
    try {
      return await validateDestination(input, this.options);
    } catch (error) {
      this.#violated = true;
      throw error;
    }
  }

  async install(context: BrowserContext): Promise<void> {
    await context.route("**/*", async (route) => {
      const request = route.request();
      if (isAllowedDataImage(request)) {
        await route.continue();
        return;
      }

      try {
        await validateDestination(request.url(), this.options);
      } catch {
        this.#violated = true;
        await route.abort("blockedbyclient");
        return;
      }

      let response;
      try {
        response = await route.fetch({ maxRedirects: 0, timeout: 30_000 });
      } catch {
        await route.abort("failed");
        return;
      }

      try {
        const location = response.headers()["location"];
        if (location !== undefined && response.status() >= 300 && response.status() < 400) {
          try {
            await validateDestination(new URL(location, request.url()).toString(), this.options);
          } catch {
            this.#violated = true;
            await route.abort("blockedbyclient");
            return;
          }
        }
        await route.fulfill({ response });
      } finally {
        await response.dispose();
      }
    });

    await context.routeWebSocket("**/*", async (webSocket) => {
      await webSocket.close({ code: 1008, reason: "WebSockets are disabled" });
    });
  }
}

export function createProductionRequestPolicy(): BrowserRequestPolicy {
  return new BrowserRequestPolicy({ resolve: resolveHost, allowTestLoopback: false });
}

export function createTestLoopbackRequestPolicy(resolve: ResolveHost): BrowserRequestPolicy {
  return new BrowserRequestPolicy({ resolve, allowTestLoopback: true });
}
