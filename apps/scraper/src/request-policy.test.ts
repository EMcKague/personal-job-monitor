import type { SafeFetch, SafeFetchOptions } from "@job-monitor/adapters";
import type { BrowserContext, Request, Route } from "playwright";
import { describe, expect, it, vi } from "vitest";
import {
  createSafeFetchForTesting,
  type SafeFetchTestDependencies,
} from "../../../packages/adapters/src/safe-fetch-internal";

const safeFetchBoundary = vi.hoisted(() => ({
  create: vi.fn<(options: SafeFetchOptions) => SafeFetch>(),
  lookup: vi.fn(),
}));

vi.mock("node:dns/promises", () => ({ lookup: safeFetchBoundary.lookup }));

vi.mock("@job-monitor/adapters", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@job-monitor/adapters")>()),
  createSafeFetch: safeFetchBoundary.create,
}));

import { createProductionRequestPolicy } from "./request-policy";

type RegisteredRoute = (route: Route) => Promise<void>;

function request(input: {
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  resourceType?: string;
}): Request {
  return {
    url: () => input.url ?? "https://8.8.8.8/openings",
    method: () => input.method ?? "GET",
    headers: () => input.headers ?? { accept: "text/html" },
    allHeaders: async () => input.headers ?? { accept: "text/html" },
    postData: () => null,
    resourceType: () => input.resourceType ?? "document",
  } as unknown as Request;
}

function harness(): {
  context: BrowserContext;
  registered(): RegisteredRoute;
  socketFetch: ReturnType<typeof vi.fn<SafeFetch>>;
} {
  let handler: RegisteredRoute | undefined;
  const socketFetch = vi.fn<SafeFetch>();
  safeFetchBoundary.create.mockReturnValue(socketFetch);
  const context = {
    route: async (_pattern: string, candidate: RegisteredRoute) => {
      handler = candidate;
    },
    routeWebSocket: async () => undefined,
  } as unknown as BrowserContext;
  return {
    context,
    registered: () => {
      if (handler === undefined) throw new Error("request route was not registered");
      return handler;
    },
    socketFetch,
  };
}

describe("production browser request policy", () => {
  it("uses the shared socket-pinned safe-fetch boundary and never Playwright transport", async () => {
    const test = harness();
    const body = "<!doctype html><h1>Open roles</h1>";
    test.socketFetch.mockResolvedValue(
      new Response(body, { headers: { "content-type": "text/html" } }),
    );
    const policy = createProductionRequestPolicy();
    await policy.install(test.context);
    let fulfilled = "";
    const route = {
      request: () => request({}),
      fetch: async () => {
        throw new Error("Playwright transport must not be called");
      },
      fulfill: async (input: { body?: string | Buffer }) => {
        fulfilled = String(input.body ?? "");
      },
      abort: async () => undefined,
    } as unknown as Route;

    await test.registered()(route);

    expect(safeFetchBoundary.create).toHaveBeenCalledOnce();
    expect(test.socketFetch).toHaveBeenCalledWith("https://8.8.8.8/openings", {
      headers: { accept: "text/html" },
    });
    expect(fulfilled).toBe(body);
  });

  it.each([
    ["POST", {}],
    ["GET", { cookie: "session=secret" }],
    ["GET", { authorization: "Bearer secret" }],
  ])("denies a %s browser request with credential headers %j", async (method, headers) => {
    const test = harness();
    const policy = createProductionRequestPolicy();
    await policy.install(test.context);
    const abort = vi.fn(async () => undefined);
    const route = {
      request: () => request({ method, headers }),
      fetch: async () => ({
        headers: () => ({}),
        status: () => 200,
        dispose: async () => undefined,
      }),
      fulfill: async () => undefined,
      abort,
    } as unknown as Route;

    await test.registered()(route);

    expect(abort).toHaveBeenCalledWith("blockedbyclient");
    expect(test.socketFetch).not.toHaveBeenCalled();
  });

  it("pins the validated public address and rejects a private DNS rebind before another request", async () => {
    safeFetchBoundary.lookup
      .mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }])
      .mockResolvedValueOnce([{ address: "10.0.0.4", family: 4 }]);
    const pinnedAddresses: string[] = [];
    const outboundUrls: string[] = [];
    safeFetchBoundary.create.mockImplementation(({ resolve }) => {
      const dependencies: SafeFetchTestDependencies = {
        resolve,
        createDispatcher: (validated) => {
          pinnedAddresses.push(validated.addresses[0] ?? "");
          return {
            close: async () => undefined,
            destroy: async () => undefined,
          } as unknown as ReturnType<SafeFetchTestDependencies["createDispatcher"]>;
        },
        request: async (url) => {
          outboundUrls.push(url);
          return new Response(null, { status: 302, headers: { location: "/rebound" } });
        },
      };
      return createSafeFetchForTesting(dependencies);
    });
    const policy = createProductionRequestPolicy();
    const test = harness();
    await policy.install(test.context);
    const abort = vi.fn(async () => undefined);
    const fulfill = vi.fn(async () => undefined);
    const route = {
      request: () => request({ url: "https://rebind.test/start" }),
      fetch: async () => {
        throw new Error("Playwright transport must not be called");
      },
      fulfill,
      abort,
    } as unknown as Route;

    await test.registered()(route);

    expect(outboundUrls).toEqual(["https://rebind.test/start"]);
    expect(pinnedAddresses).toEqual(["8.8.8.8"]);
    expect(safeFetchBoundary.lookup).toHaveBeenCalledTimes(2);
    expect(fulfill).not.toHaveBeenCalled();
    expect(abort).toHaveBeenCalledWith("blockedbyclient");
  });
});
