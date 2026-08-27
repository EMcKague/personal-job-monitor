import { readFile } from "node:fs/promises";
import { createSocket } from "node:dgram";
import { createServer, type Server } from "node:https";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import type { SafeFetch } from "@job-monitor/adapters";
import { ScrapeResultSchema, type SourceAssignment } from "@job-monitor/core";
import { chromium, type Browser, type BrowserContextOptions } from "playwright";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const testTransport = vi.hoisted(() => ({
  createSafeFetch: vi.fn<() => SafeFetch>(),
}));

vi.mock("@job-monitor/adapters", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@job-monitor/adapters")>()),
  createSafeFetch: testTransport.createSafeFetch,
}));

import { scrapeBrowserSource, scrapeBrowserSourceWithSignal } from "./browser-adapter";
import * as browserAdapterModule from "./browser-adapter";
import { createLoopbackFixtureSafeFetch } from "./browser-adapter.test-support";
import * as requestPolicyModule from "./request-policy";

const SOURCE_ID = "00000000-0000-4000-8000-000000000001";
const RUN_ID = "10000000-0000-4000-8000-000000000001";

const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC3komWnPUNCeE0
eo7tw85O7ElxlB3NCk3+dLRqNQQVDHTv6ykoMvlNwEug33BvKNvGgB37OK3vqGyg
yWTe3D8tmVSmwc4+zU+/48yaJVlFKLRSqhz1+kPqfoBF+luDS0xsGKnA4OePiYDq
ugIe/ofPq6ACxC+EoT2CAn1QCBjna+7zku7/gw+V+3lTsr+JA61M9lVfYw1Q5l8N
/uVKDebglm4VFm9ME+aM8jAomrpnsQdOs3jHWOZOcyn6jbyF1qZlnVjX/LFwu1na
AO4DMG0VZoGH3owBRXGwMAsBehOV4+aYKponBzWn1Uhn+O5pSgG01MoekWSyzsoN
SAh9TrwfAgMBAAECggEAAc5HqCBPN1uUH0VapTiDbv0oIMFLe9UQt77Vbg/KFl7r
R2bS1tyDbNLQbjMNcX0MPqX+yVieoOuoTJ5d6H5bWYsfBrwdZv0mmnDoyA5w9Uk+
YQUnSuXogBVXhZtDJN9zlwqMBwUYUB62wLH0ci/EJx/mUMXFW6cpRn4qaptTYm3x
jOf5ApUQxL35tMPOuAb4nuBXBXqyK3Jj/xn6pYtlhhHl0BZUmNONQY/MUNnjn/aB
RMQgxEncp/5WS1OnvN/UjRBUUW8s9kxtOgSY0iHLZy4MWntgH/jzUWSrieWKaVBB
utNmxo0zlraSUCpEV3vkDHRHH9vEAZZzc2U+DguXuQKBgQDfKsEGGIex7QDDGQsa
XFChfR/UbAbSLZd41VhpRCHumUa6NaXATVhmGaQ7FeehZ5EeYpYVVI6h9euF6UZz
q+HHA9SbNunMaRaz5d5SpdTTGTKweSweeKgMYdruSs5zKHxPKAb2Y4oRteQw1tBP
SzxRUGHBbQHNZAwiFULj3w2n3QKBgQDSlINhq07a4qTjXOs6wUHOm8EqJ1VRZeSm
oikaISlJQoGDZrrDoSIkZ/UzCEMN+OjT+Z4O9KUi97x/z6J62ZaHQLa8U0TuIjSV
7M2pGcQUWT7Zwfl1Lbahi0SGUpYoDc3yHjCh1BzH6oovn9vwhpaKDgHCQhWDjQCa
j2+DWK4SKwKBgQDDj52yj9BpdLzUOp/mK7tkqFc6OKgJinZQJvTg2hm6EotOJjDn
wV+TqSintlxSroUW0WGfs4eCGhSYNoHMX3Tsh0jJ82cR/40rfGZEmplTm6M1zhmB
Yk4w+5d0dg1QEMxOOU9Qno2hU3lx6uyEb/OddgkUDUglCmUvgN4q/Y3j6QKBgCdI
sWHNFX7b/Sq1MOTbHK2wfM6iW9Y9jfRQGB7ZxNv33jVnOrw4GSh1hFaq2eeHYdf5
nzTnCs+FK9MkJwmIAf7lYbGsTxWlp+24KX28YsnxBDqXZzQm/QUR+Aye54g9Wwgp
/aSS73OUG4da6Srr0LWce1OEBINwEIbE72avannVAoGBAJmZuoxVBSm2QkpOXN5S
aJ/EOSmX1fWTCZt/ikV6J+p6cioMk1j9HikDnNsJvgEtPoyrjSK8DxjCJ78Jaz8t
nVKLLThjsN2QCR9f+f+ZEme5H3fKFtkQLBxIkMcGgSLoO4AWn7+W+4xwX3+hBQgU
2CM+4NTxQcQieJaCqw/27KdP
-----END PRIVATE KEY-----`;

const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIDNjCCAh6gAwIBAgIUa52YTYApFHmnNFaUuLpY/XWo52IwDQYJKoZIhvcNAQEL
BQAwFzEVMBMGA1UEAwwMZml4dHVyZS50ZXN0MB4XDTI2MDgyNzA2MTAwNFoXDTI2
MDgyOTA2MTAwNFowFzEVMBMGA1UEAwwMZml4dHVyZS50ZXN0MIIBIjANBgkqhkiG
9w0BAQEFAAOCAQ8AMIIBCgKCAQEAt5KJlpz1DQnhNHqO7cPOTuxJcZQdzQpN/nS0
ajUEFQx07+spKDL5TcBLoN9wbyjbxoAd+zit76hsoMlk3tw/LZlUpsHOPs1Pv+PM
miVZRSi0Uqoc9fpD6n6ARfpbg0tMbBipwODnj4mA6roCHv6Hz6ugAsQvhKE9ggJ9
UAgY52vu85Lu/4MPlft5U7K/iQOtTPZVX2MNUOZfDf7lSg3m4JZuFRZvTBPmjPIw
KJq6Z7EHTrN4x1jmTnMp+o28hdamZZ1Y1/yxcLtZ2gDuAzBtFWaBh96MAUVxsDAL
AXoTlePmmCqaJwc1p9VIZ/juaUoBtNTKHpFkss7KDUgIfU68HwIDAQABo3oweDAd
BgNVHQ4EFgQUcG+nDMSnrUauSgrl70+JDpMdM+MwHwYDVR0jBBgwFoAUcG+nDMSn
rUauSgrl70+JDpMdM+MwDwYDVR0TAQH/BAUwAwEB/zAlBgNVHREEHjAcggxmaXh0
dXJlLnRlc3SCDHByaXZhdGUudGVzdDANBgkqhkiG9w0BAQsFAAOCAQEAqFdQ7WEF
qR3pzmSQJ0HHVzHR1DrClBvTXtEEyL0yM4UZwFAXftZKaAzroOcTdAd8sAdr+oHp
k13u/pT4QKYhHHfP4B1HyZ2p0n/+nDQ3f/wPYArddp/tE1Z37+5NpXICoFvNhImK
q3gUPrsyoimoZ3Js5jhbQ2TKgBKELeLzkCcmToWdVTY5rlq+hwYlBlB4Cjw8MwBU
Aw5A+waFE/+Ax9C2SwIHGrVgqYBCGdy6C1TrO0XKeWvdFe5lA9qOR3zGZe558iJz
TIRfl7/iN+WvH7QdGqdEniuos6UX9ljt1iDC0/KsD956OWzQvLZPzhFMBbmo2CNO
aC761zjQf+ZEvg==
-----END CERTIFICATE-----`;

const selectors = {
  itemSelector: ".job-card",
  titleSelector: ".job-title",
  urlSelector: "a.job-link",
  locationSelector: ".location",
  descriptionSelector: ".job-description",
  nextPageSelector: "a.next-page",
};

let fixtureHtml = "";
let fixtureServer: Server;
let fixturePort = 0;
let browser: Browser;
const requests: string[] = [];
let websocketUpgrades = 0;

function fixtureUrl(path: string): string {
  return `https://127.0.0.1:${fixturePort}${path}`;
}

function assignment(path: string, overrides: Partial<SourceAssignment> = {}): SourceAssignment {
  return {
    id: SOURCE_ID,
    name: "Rendered careers",
    url: fixtureUrl(path),
    adapterType: "playwright",
    adapterConfig: selectors,
    leaseOwner: RUN_ID,
    budgetMs: 240_000,
    ...overrides,
  };
}

function testResolve(hostname: string): Promise<string[]> {
  if (hostname === "127.0.0.1") return Promise.resolve(["127.0.0.1"]);
  if (hostname === "private.test") return Promise.resolve(["10.0.0.4"]);
  return Promise.resolve([]);
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: resolvePromise };
}

async function tcpConnectionProbe(): Promise<{
  port: number;
  connections: number[];
  close(): Promise<void>;
}> {
  const connections: number[] = [];
  const server = createTcpServer((socket) => {
    connections.push(connections.length + 1);
    socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    connections,
    close: async () =>
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

beforeAll(async () => {
  fixtureHtml = await readFile(
    fileURLToPath(new URL("./fixtures/rendered-board.html", import.meta.url)),
    "utf8",
  );
  fixtureServer = createServer({ key: TEST_KEY, cert: TEST_CERT }, (request, response) => {
    const path = request.url ?? "/";
    requests.push(`${request.headers.host ?? ""}${path}`);
    if (path === "/redirect") {
      response.writeHead(302, { location: fixtureUrl("/jobs") });
      response.end();
      return;
    }
    if (path === "/redirect-private") {
      response.writeHead(302, {
        location: `https://private.test:${fixturePort}/private-target`,
      });
      response.end();
      return;
    }
    response.writeHead(path.includes("status=403") ? 403 : 200, {
      "content-type": path.endsWith(".js") ? "application/javascript" : "text/html; charset=utf-8",
    });
    response.end(
      path.endsWith(".js") ? "self.addEventListener('fetch', () => undefined);" : fixtureHtml,
    );
  });
  fixtureServer.on("upgrade", (_request, socket) => {
    websocketUpgrades += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    fixtureServer.once("error", reject);
    fixtureServer.listen(0, "127.0.0.1", () => resolve());
  });
  fixturePort = (fixtureServer.address() as AddressInfo).port;
  testTransport.createSafeFetch.mockImplementation(() =>
    createLoopbackFixtureSafeFetch(testResolve),
  );
  browser = await chromium.launch({
    headless: true,
    args: [
      "--ignore-certificate-errors",
      "--no-proxy-server",
      "--host-resolver-rules=MAP private.test 127.0.0.1",
    ],
  });
}, 120_000);

afterAll(async () => {
  await browser?.close();
  if (fixtureServer) {
    await new Promise<void>((resolve, reject) =>
      fixtureServer.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

describe("rendered Playwright extraction", () => {
  it("renders selector cards, follows an HTTPS redirect and pagination, and enriches descriptions", async () => {
    requests.length = 0;
    websocketUpgrades = 0;

    const result = await scrapeBrowserSource(browser, assignment("/redirect"));

    expect(result).toMatchObject({
      sourceId: SOURCE_ID,
      adapterVersion: "playwright-v1",
      complete: true,
      emptyResultConfirmed: false,
      diagnostics: [],
      jobs: [
        {
          title: "Web Developer",
          canonicalUrl: fixtureUrl("/job/web"),
          descriptionText: "Build accessible web experiences.",
        },
        {
          title: "Platform Engineer",
          canonicalUrl: fixtureUrl("/job/platform"),
          descriptionText: "Operate reliable cloud systems.",
        },
      ],
    });
    expect(requests.some((value) => value.endsWith("/job/web"))).toBe(true);
    expect(requests.some((value) => value.endsWith("/job/platform"))).toBe(true);
    expect(requests.some((value) => value.endsWith("/popup"))).toBe(false);
    expect(requests.some((value) => value.endsWith("/sw.js"))).toBe(false);
    expect(websocketUpgrades).toBe(0);
    expect(ScrapeResultSchema.safeParse(result).success).toBe(true);
  });

  it("prefers JSON-LD inserted by client-side rendering over selector cards", async () => {
    const result = await scrapeBrowserSource(browser, assignment("/jobs?mode=jsonld"));

    expect(result).toMatchObject({
      complete: true,
      jobs: [
        {
          sourceJobId: "rendered-jsonld-1",
          title: "Rendered JSON-LD Engineer",
          descriptionText: "Rendered structured description.",
        },
      ],
    });
  });

  it.each([
    ["captcha", "captcha_detected"],
    ["denied", "policy_disallowed"],
  ] as const)("returns a safe nonretryable %s result", async (mode, category) => {
    const result = await scrapeBrowserSource(browser, assignment(`/jobs?mode=${mode}`));

    expect(result).toMatchObject({
      complete: false,
      emptyResultConfirmed: false,
      jobs: [],
      diagnostics: [{ category, retryable: false }],
    });
    expect(JSON.stringify(result.diagnostics)).not.toContain(fixtureHtml);
  });

  it("classifies rendered access-denied text before its HTTP status", async () => {
    const result = await scrapeBrowserSource(browser, assignment("/jobs?mode=denied&status=403"));

    expect(result).toMatchObject({
      complete: false,
      diagnostics: [{ category: "policy_disallowed", retryable: false }],
    });
  });

  it("aborts a subrequest that resolves privately and keeps the result incomplete", async () => {
    requests.length = 0;

    const result = await scrapeBrowserSource(browser, assignment("/jobs?mode=probe-private"));

    expect(result).toMatchObject({
      complete: false,
      emptyResultConfirmed: false,
      diagnostics: [{ category: "policy_disallowed", retryable: false }],
    });
    expect(requests.some((value) => value.includes("private-resource.png"))).toBe(false);
  });

  it("validates a redirect destination before the private target is requested", async () => {
    requests.length = 0;

    const result = await scrapeBrowserSource(browser, assignment("/redirect-private"));

    expect(result).toMatchObject({
      complete: false,
      diagnostics: [{ category: "policy_disallowed", retryable: false }],
    });
    expect(requests.some((value) => value.includes("private-target"))).toBe(false);
  });

  it("stops detail work after a later pagination URL fails the public policy", async () => {
    requests.length = 0;

    const result = await scrapeBrowserSource(browser, assignment("/jobs?mode=private-next"));

    expect(result).toMatchObject({
      complete: false,
      diagnostics: [{ category: "policy_disallowed", retryable: false }],
    });
    expect(requests.some((value) => value.includes("private-page"))).toBe(false);
    expect(requests.some((value) => value.endsWith("/job/web"))).toBe(false);
  });

  it.each([
    ["later-captcha", "captcha_detected"],
    ["later-denied", "policy_disallowed"],
  ] as const)(
    "preserves a %s diagnostic from pagination and stops detail work",
    async (mode, category) => {
      requests.length = 0;

      const result = await scrapeBrowserSource(browser, assignment(`/jobs?mode=${mode}&page=1`));

      expect(result).toMatchObject({
        complete: false,
        diagnostics: [{ category, retryable: false }],
      });
      expect(requests.some((value) => value.endsWith("/job/web"))).toBe(false);
    },
  );

  it("requests at most 25 rendered pagination pages", async () => {
    requests.length = 0;

    const result = await scrapeBrowserSource(browser, assignment("/jobs?mode=endless&page=1"));

    expect(result).toMatchObject({
      complete: false,
      emptyResultConfirmed: false,
      diagnostics: [{ category: "pagination_incomplete", retryable: false }],
    });
    expect(result.jobs).toHaveLength(25);
    expect(requests.filter((value) => value.includes("mode=endless"))).toHaveLength(25);
  }, 20_000);

  it("classifies an invalid selector configuration without navigating", async () => {
    requests.length = 0;
    const result = await scrapeBrowserSource(
      browser,
      assignment("/jobs", {
        adapterConfig: {
          itemSelector: "[",
          titleSelector: ".job-title",
          urlSelector: "a.job-link",
        },
      }),
    );

    expect(result).toMatchObject({
      complete: false,
      diagnostics: [{ category: "payload_invalid", retryable: false }],
    });
    expect(requests).toEqual([]);
  });

  it("prevents WebRTC from sending STUN outside Playwright request routing", async () => {
    const udp = createSocket("udp4");
    const packets: Buffer[] = [];
    udp.on("message", (packet) => packets.push(packet));
    await new Promise<void>((resolve, reject) => {
      udp.once("error", reject);
      udp.bind(0, "127.0.0.1", resolve);
    });
    const udpPort = (udp.address() as AddressInfo).port;

    try {
      const result = await scrapeBrowserSource(
        browser,
        assignment(`/jobs?mode=egress&udpPort=${udpPort}`),
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 50));

      expect(result.complete).toBe(true);
      expect(packets).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => udp.close(() => resolve()));
    }
  });

  it("prevents non-image data documents from executing", async () => {
    requests.length = 0;

    const result = await scrapeBrowserSource(browser, assignment("/jobs?mode=egress&udpPort=9"));

    expect(result.complete).toBe(true);
    expect(requests.some((value) => value.includes("data-document-executed"))).toBe(false);
  });

  it("removes WebTransport before fixture JavaScript", async () => {
    requests.length = 0;

    const result = await scrapeBrowserSource(browser, assignment("/jobs?mode=egress&udpPort=9"));

    expect(result.complete).toBe(true);
    expect(requests.some((value) => value.includes("webtransport-api-exposed"))).toBe(false);
  });

  it("prevents fetchLater activation now and at page close from opening direct sockets", async () => {
    const immediate = await tcpConnectionProbe();
    const onClose = await tcpConnectionProbe();
    const routedUrls: string[] = [];
    testTransport.createSafeFetch.mockImplementationOnce(() => {
      const transport = createLoopbackFixtureSafeFetch(testResolve);
      return async (url, init) => {
        routedUrls.push(url);
        return await transport(url, init);
      };
    });

    try {
      const result = await scrapeBrowserSource(
        browser,
        assignment(
          `/jobs?mode=deferred-egress&immediatePort=${immediate.port}&closePort=${onClose.port}`,
        ),
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 100));

      expect(result.complete).toBe(true);
      const routedPorts = routedUrls.map((url) => Number(new URL(url).port));
      expect(routedPorts).not.toContain(immediate.port);
      expect(routedPorts).not.toContain(onClose.port);
      expect({
        immediate: immediate.connections,
        pageClose: onClose.connections,
      }).toEqual({ immediate: [], pageClose: [] });
    } finally {
      await immediate.close();
      await onClose.close();
    }
  });
});

describe("production browser policy construction", () => {
  it("does not export a production-selectable loopback or TLS bypass", () => {
    expect(browserAdapterModule).not.toHaveProperty("scrapeBrowserSourceForTest");
    expect(requestPolicyModule).not.toHaveProperty("BrowserRequestPolicy");
    expect(requestPolicyModule).not.toHaveProperty("createTestLoopbackRequestPolicy");
  });

  it("rejects initial HTTP and ignores attempted loopback/TLS overrides before context creation", async () => {
    let contextCount = 0;
    const fakeBrowser = {
      newContext: async () => {
        contextCount += 1;
        throw new Error("context must not be created");
      },
    } as unknown as Browser;
    const insecure = {
      ...assignment("/jobs"),
      url: "http://127.0.0.1/jobs",
    };
    const attemptedOverrides = {
      resolve: async () => ["8.8.8.8"],
      ignoreHTTPSErrors: true,
    };

    const insecureResult = await (
      scrapeBrowserSource as unknown as (
        browser: Browser,
        source: SourceAssignment,
        options: unknown,
      ) => ReturnType<typeof scrapeBrowserSource>
    )(fakeBrowser, insecure, attemptedOverrides);

    expect(insecureResult.diagnostics).toMatchObject([
      { category: "policy_disallowed", retryable: false },
    ]);
    expect(contextCount).toBe(0);
  });

  it("hard-codes download, service-worker, and TLS protections in a production context", async () => {
    const contextOptions: BrowserContextOptions[] = [];
    const fakeContext = {
      route: async () => undefined,
      routeWebSocket: async () => undefined,
      addInitScript: async () => undefined,
      on: () => fakeContext,
      newPage: async () => {
        throw new Error("stop after policy construction");
      },
      close: async () => undefined,
    };
    const fakeBrowser = {
      newContext: async (options: BrowserContextOptions) => {
        contextOptions.push(options);
        return fakeContext;
      },
    } as unknown as Browser;

    await scrapeBrowserSource(fakeBrowser, {
      ...assignment("/jobs"),
      url: "https://8.8.8.8/jobs",
    });

    expect(contextOptions).toEqual([
      expect.objectContaining({
        acceptDownloads: false,
        serviceWorkers: "block",
        ignoreHTTPSErrors: false,
      }),
    ]);
  });

  it("propagates a browser disconnect raised during navigation", async () => {
    const fakePage = {
      on: () => fakePage,
      goto: async () => {
        throw new Error("browser has been closed");
      },
    };
    const fakeContext = {
      route: async () => undefined,
      routeWebSocket: async () => undefined,
      addInitScript: async () => undefined,
      on: () => fakeContext,
      newPage: async () => fakePage,
      close: async () => undefined,
    };
    const fakeBrowser = {
      newContext: async () => fakeContext,
    } as unknown as Browser;

    await expect(
      scrapeBrowserSource(fakeBrowser, {
        ...assignment("/jobs"),
        url: "https://8.8.8.8/jobs",
      }),
    ).rejects.toThrow("browser has been closed");
  });

  it("aborts an active pinned request before successful adapter cleanup completes", async () => {
    const requestStarted = deferred<void>();
    const releaseRequest = deferred<Response>();
    const routeSettled = deferred<void>();
    let requestSignal: AbortSignal | null | undefined;
    let activeRequests = 0;
    testTransport.createSafeFetch.mockImplementationOnce(() => async (_url, init) => {
      requestSignal = init?.signal;
      activeRequests += 1;
      requestStarted.resolve();
      try {
        return await new Promise<Response>((resolve, reject) => {
          const abort = () => reject(requestSignal?.reason);
          requestSignal?.addEventListener("abort", abort, { once: true });
          void releaseRequest.promise.then((response) => {
            requestSignal?.removeEventListener("abort", abort);
            resolve(response);
          }, reject);
        });
      } finally {
        activeRequests -= 1;
      }
    });
    let routeHandler: ((route: unknown) => Promise<void>) | undefined;
    let closeCount = 0;
    const backgroundRoute = {
      request: () => ({
        url: () => "https://8.8.8.8/background",
        method: () => "GET",
        postData: () => null,
        allHeaders: async () => ({ accept: "text/html" }),
        resourceType: () => "document",
      }),
      fulfill: async () => undefined,
      abort: async () => undefined,
    };
    const fakePage = {
      on: () => fakePage,
      goto: async () => {
        if (routeHandler === undefined) throw new Error("route handler missing");
        void routeHandler(backgroundRoute).then(() => routeSettled.resolve());
        await requestStarted.promise;
        return { status: () => 200 };
      },
      locator: () => ({
        first: () => ({ waitFor: async () => undefined }),
      }),
      url: () => "https://8.8.8.8/jobs",
      content: async () =>
        '<article class="job-card"><h2 class="job-title">Cleanup Engineer</h2><a class="job-link" href="/job/cleanup"></a><span class="location">Remote</span><div class="job-description">Cleanup safely.</div></article>',
    };
    const fakeContext = {
      route: async (_pattern: string, handler: (route: unknown) => Promise<void>) => {
        routeHandler = handler;
      },
      routeWebSocket: async () => undefined,
      addInitScript: async () => undefined,
      newPage: async () => fakePage,
      on: () => fakeContext,
      close: async () => {
        closeCount += 1;
      },
    };
    const fakeBrowser = {
      newContext: async () => fakeContext,
    } as unknown as Browser;

    const result = await scrapeBrowserSource(fakeBrowser, {
      ...assignment("/jobs"),
      url: "https://8.8.8.8/jobs",
    });
    const routeState = await Promise.race([
      routeSettled.promise.then(() => "settled" as const),
      new Promise<"pending">((resolve) => setImmediate(() => resolve("pending"))),
    ]);
    const signalAbortedAtCompletion = requestSignal?.aborted;
    const activeAtCompletion = activeRequests;
    if (routeState === "pending") {
      releaseRequest.resolve(new Response("", { status: 200 }));
      await routeSettled.promise;
    }

    expect(result.complete).toBe(true);
    expect(signalAbortedAtCompletion).toBe(true);
    expect(routeState).toBe("settled");
    expect(activeAtCompletion).toBe(0);
    expect(closeCount).toBe(1);
  });

  it("closes an active production context as soon as the worker signal aborts", async () => {
    const navigationStarted = deferred<void>();
    const releaseNavigation = deferred<void>();
    let closeCount = 0;
    const fakePage = {
      on: () => fakePage,
      goto: async () => {
        navigationStarted.resolve();
        await releaseNavigation.promise;
        return null;
      },
      locator: () => ({
        first: () => ({ waitFor: async () => undefined }),
      }),
      url: () => "https://8.8.8.8/jobs",
      content: async () => "<main></main>",
    };
    const fakeContext = {
      route: async () => undefined,
      routeWebSocket: async () => undefined,
      addInitScript: async () => undefined,
      newPage: async () => fakePage,
      on: () => fakeContext,
      close: async () => {
        closeCount += 1;
      },
    };
    const fakeBrowser = {
      newContext: async () => fakeContext,
    } as unknown as Browser;
    const controller = new AbortController();
    const pending = scrapeBrowserSourceWithSignal(
      fakeBrowser,
      { ...assignment("/jobs"), url: "https://8.8.8.8/jobs" },
      controller.signal,
    );
    await navigationStarted.promise;

    controller.abort();
    for (let index = 0; index < 4; index += 1) await Promise.resolve();
    const closedBeforeNavigationReleased = closeCount;
    releaseNavigation.resolve();

    await expect(pending).resolves.toMatchObject({
      complete: false,
      diagnostics: [{ category: "time_budget_exceeded", retryable: false }],
    });
    expect(closedBeforeNavigationReleased).toBe(1);
  });
});
