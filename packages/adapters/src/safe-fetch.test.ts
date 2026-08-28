import { describe, expect, it } from "vitest";
import * as adapterPackage from "./index";
import { createSafeFetch } from "./safe-fetch";
import {
  createPinnedConnectOptions,
  createSafeFetchForTesting,
  type SafeFetchTestDependencies,
} from "./safe-fetch-internal";

const TEN_MIB = 10 * 1024 * 1024;

type RequestHook = SafeFetchTestDependencies["request"];
type Dispatcher = ReturnType<SafeFetchTestDependencies["createDispatcher"]>;

type DispatcherRecord = {
  address: string;
  hostname: string;
  dispatcher: Dispatcher;
  closed: boolean;
};

function fakeDispatcher(record: DispatcherRecord): Dispatcher {
  return {
    close: async () => {
      record.closed = true;
    },
    destroy: async () => {
      record.closed = true;
    },
  } as unknown as Dispatcher;
}

function createHarness(input: {
  resolve?: SafeFetchTestDependencies["resolve"];
  request: RequestHook;
  scheduleTimeout?: SafeFetchTestDependencies["scheduleTimeout"];
  cancelTimeout?: SafeFetchTestDependencies["cancelTimeout"];
}) {
  const dispatchers: DispatcherRecord[] = [];
  const deps: SafeFetchTestDependencies = {
    resolve: input.resolve ?? (async () => ["8.8.8.8"]),
    createDispatcher: (validated) => {
      const record: DispatcherRecord = {
        address: validated.addresses[0] ?? "",
        hostname: validated.hostname,
        closed: false,
        dispatcher: undefined as unknown as Dispatcher,
      };
      record.dispatcher = fakeDispatcher(record);
      dispatchers.push(record);
      return record.dispatcher;
    },
    request: input.request,
    ...(input.scheduleTimeout ? { scheduleTimeout: input.scheduleTimeout } : {}),
    ...(input.cancelTimeout ? { cancelTimeout: input.cancelTimeout } : {}),
  };

  return { deps, dispatchers };
}

describe("production safe fetch construction", () => {
  it("exposes one resolver-only factory without test dispatcher or request seams", () => {
    const safeFetch = createSafeFetch({ resolve: async () => ["8.8.8.8"] });

    expect(safeFetch).toBeTypeOf("function");
    expect(adapterPackage).not.toHaveProperty("createSafeFetchForTesting");
    expect(adapterPackage).not.toHaveProperty("createProductionSafeFetch");
    expect(adapterPackage).not.toHaveProperty("createPinnedConnectOptions");
    expect(adapterPackage).not.toHaveProperty("createPinnedDispatcher");
    expect(adapterPackage).not.toHaveProperty("productionUndiciRequest");
  });
});

describe("safe fetch engine", () => {
  it("validates the initial URL before creating a connection", async () => {
    let requested = false;
    const harness = createHarness({
      resolve: async () => ["127.0.0.1"],
      request: async () => {
        requested = true;
        return new Response("should not be requested");
      },
    });

    await expect(
      createSafeFetchForTesting(harness.deps)("https://jobs.example.com"),
    ).rejects.toThrow("non-public address");
    expect(requested).toBe(false);
    expect(harness.dispatchers).toHaveLength(0);
  });

  it("revalidates a relative redirect and pins each request to its chosen address", async () => {
    const calls: Array<{
      url: string;
      dispatcher: Dispatcher;
      redirect: RequestRedirect | undefined;
      accept: string | null;
      cache: RequestCache | undefined;
    }> = [];
    const resolutions = [
      ["8.8.8.8", "1.1.1.1"],
      ["9.9.9.9", "8.8.4.4"],
    ];
    let redirectBodyCanceled = false;
    const harness = createHarness({
      resolve: async () => resolutions.shift() ?? [],
      request: async (url, init, dispatcher) => {
        calls.push({
          url,
          dispatcher,
          redirect: init.redirect,
          accept: new Headers(init.headers).get("accept"),
          cache: init.cache,
        });
        if (calls.length === 1) {
          return new Response(
            new ReadableStream({
              pull() {},
              cancel() {
                redirectBodyCanceled = true;
              },
            }),
            { status: 302, headers: { location: "/openings" } },
          );
        }
        return new Response("job payload", { headers: { "x-fixture": "final" } });
      },
    });

    const response = await createSafeFetchForTesting(harness.deps)(
      "https://jobs.example.com/start",
      {
        headers: { accept: "application/json" },
      },
    );

    expect(await response.text()).toBe("job payload");
    expect(response.headers.get("x-fixture")).toBe("final");
    expect(calls.map(({ url }) => url)).toEqual([
      "https://jobs.example.com/start",
      "https://jobs.example.com/openings",
    ]);
    expect(calls.map(({ redirect }) => redirect)).toEqual(["manual", "manual"]);
    expect(calls.map(({ accept }) => accept)).toEqual(["application/json", "application/json"]);
    expect(calls.map(({ cache }) => cache)).toEqual([undefined, undefined]);
    expect(harness.dispatchers.map(({ address }) => address)).toEqual(["8.8.8.8", "9.9.9.9"]);
    expect(calls.map(({ dispatcher }) => dispatcher)).toEqual(
      harness.dispatchers.map(({ dispatcher }) => dispatcher),
    );
    expect(harness.dispatchers.every(({ closed }) => closed)).toBe(true);
    expect(redirectBodyCanceled).toBe(true);
  });

  it("drops hostile RequestInit metadata and forces no referrer across origins", async () => {
    const calls: Array<{ init: RequestInit; url: string }> = [];
    const harness = createHarness({
      request: async (url, init) => {
        calls.push({ init, url });
        if (calls.length === 1) {
          return new Response(null, {
            status: 302,
            headers: { location: "https://other.example/final?visible=1" },
          });
        }
        return new Response("job payload");
      },
    });

    await createSafeFetchForTesting(harness.deps)("https://jobs.example.com/private/start", {
      cache: "reload",
      credentials: "include",
      headers: { accept: "application/json" },
      integrity: "sha256-attacker-controlled",
      keepalive: true,
      mode: "same-origin",
      referrer: "https://secret.example/account?access_token=do-not-leak",
      referrerPolicy: "unsafe-url",
    });

    expect(calls.map(({ url }) => url)).toEqual([
      "https://jobs.example.com/private/start",
      "https://other.example/final?visible=1",
    ]);
    for (const { init } of calls) {
      expect(init).toMatchObject({
        credentials: "omit",
        method: "GET",
        redirect: "manual",
        referrer: "",
        referrerPolicy: "no-referrer",
      });
      expect(new Headers(init.headers).get("accept")).toBe("application/json");
      expect(new Headers(init.headers).has("referer")).toBe(false);
      expect(init).not.toHaveProperty("body");
      expect(init).not.toHaveProperty("cache");
      expect(init).not.toHaveProperty("integrity");
      expect(init).not.toHaveProperty("keepalive");
      expect(init).not.toHaveProperty("mode");
    }
  });

  it("rejects a redirect to the cloud metadata address before connecting", async () => {
    const calls: string[] = [];
    let redirectBodyCanceled = false;
    const harness = createHarness({
      request: async (url) => {
        calls.push(url);
        return new Response(
          new ReadableStream({
            pull() {},
            cancel() {
              redirectBodyCanceled = true;
            },
          }),
          {
            status: 302,
            headers: { location: "https://169.254.169.254/latest/meta-data" },
          },
        );
      },
    });

    await expect(
      createSafeFetchForTesting(harness.deps)("https://jobs.example.com"),
    ).rejects.toThrow("non-public address");
    expect(calls).toEqual(["https://jobs.example.com/"]);
    expect(harness.dispatchers).toHaveLength(1);
    expect(redirectBodyCanceled).toBe(true);
  });

  it("cancels the response body when an invalid redirect location is rejected", async () => {
    let bodyCanceled = false;
    const harness = createHarness({
      request: async () =>
        new Response(
          new ReadableStream({
            pull() {},
            cancel() {
              bodyCanceled = true;
            },
          }),
          { status: 302, headers: { location: "https://[" } },
        ),
    });

    await expect(
      createSafeFetchForTesting(harness.deps)("https://jobs.example.com"),
    ).rejects.toThrow("invalid redirect location");
    expect(bodyCanceled).toBe(true);
    expect(harness.dispatchers[0]?.closed).toBe(true);
  });

  it("resolves the same hostname again before a redirect connection to resist DNS rebinding", async () => {
    let resolution = 0;
    const calls: string[] = [];
    const harness = createHarness({
      resolve: async () => {
        resolution += 1;
        return resolution === 1 ? ["8.8.8.8"] : ["10.0.0.4"];
      },
      request: async (url) => {
        calls.push(url);
        return new Response(null, { status: 307, headers: { location: "/again" } });
      },
    });

    await expect(
      createSafeFetchForTesting(harness.deps)("https://jobs.example.com/start"),
    ).rejects.toThrow("non-public address");
    expect(resolution).toBe(2);
    expect(calls).toEqual(["https://jobs.example.com/start"]);
    expect(harness.dispatchers.map(({ address }) => address)).toEqual(["8.8.8.8"]);
  });

  it("stops after five redirects", async () => {
    const calls: string[] = [];
    const harness = createHarness({
      request: async (url) => {
        calls.push(url);
        const hop = Number(new URL(url).pathname.slice(1) || "0");
        return new Response(null, {
          status: 302,
          headers: { location: `/${hop + 1}` },
        });
      },
    });

    await expect(
      createSafeFetchForTesting(harness.deps)("https://jobs.example.com/0"),
    ).rejects.toThrow("too many redirects");
    expect(calls).toHaveLength(6);
    expect(calls.at(-1)).toBe("https://jobs.example.com/5");
  });

  it("rejects an advertised response larger than 10 MiB and cancels its body", async () => {
    let bodyCanceled = false;
    const harness = createHarness({
      request: async () =>
        new Response(
          new ReadableStream({
            pull() {},
            cancel() {
              bodyCanceled = true;
            },
          }),
          { headers: { "content-length": String(TEN_MIB + 1) } },
        ),
    });

    await expect(
      createSafeFetchForTesting(harness.deps)("https://jobs.example.com"),
    ).rejects.toThrow("response exceeds 10 MiB limit");
    expect(bodyCanceled).toBe(true);
    expect(harness.dispatchers[0]?.closed).toBe(true);
  });

  it("rejects a streamed response that crosses 10 MiB and cancels its reader", async () => {
    let bodyCanceled = false;
    const harness = createHarness({
      request: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(TEN_MIB));
              controller.enqueue(new Uint8Array([1]));
            },
            cancel() {
              bodyCanceled = true;
            },
          }),
        ),
    });

    await expect(
      createSafeFetchForTesting(harness.deps)("https://jobs.example.com"),
    ).rejects.toThrow("response exceeds 10 MiB limit");
    expect(bodyCanceled).toBe(true);
    expect(harness.dispatchers[0]?.closed).toBe(true);
  });

  it("aborts a request after the default 20-second timeout and closes its dispatcher", async () => {
    let scheduledDelay = 0;
    let timeoutCanceled = false;
    let fireTimeout: (() => void) | undefined;
    const harness = createHarness({
      request: async (_url, init) => {
        queueMicrotask(() => fireTimeout?.());
        return await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason ?? new Error("aborted")),
            { once: true },
          );
        });
      },
      scheduleTimeout: (callback, delay) => {
        scheduledDelay = delay;
        fireTimeout = callback;
        return Symbol("timeout");
      },
      cancelTimeout: () => {
        timeoutCanceled = true;
      },
    });

    await expect(
      createSafeFetchForTesting(harness.deps)("https://jobs.example.com"),
    ).rejects.toThrow("network timeout");
    expect(scheduledDelay).toBe(20_000);
    expect(timeoutCanceled).toBe(true);
    expect(harness.dispatchers[0]?.closed).toBe(true);
  });

  it("aborts and cancels a response body when the timeout expires during streaming", async () => {
    let bodyCanceled = false;
    let firstChunkDelivered = false;
    let fireTimeout: (() => void) | undefined;
    const harness = createHarness({
      request: async () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                if (firstChunkDelivered) return;
                firstChunkDelivered = true;
                controller.enqueue(new Uint8Array([1, 2, 3]));
                queueMicrotask(() => fireTimeout?.());
              },
              cancel() {
                bodyCanceled = true;
              },
            },
            { highWaterMark: 0 },
          ),
        ),
      scheduleTimeout: (callback) => {
        fireTimeout = callback;
        return Symbol("timeout");
      },
      cancelTimeout: () => undefined,
    });

    await expect(
      createSafeFetchForTesting(harness.deps)("https://jobs.example.com"),
    ).rejects.toThrow("network timeout");
    await Promise.resolve();

    expect(firstChunkDelivered).toBe(true);
    expect(bodyCanceled).toBe(true);
    expect(harness.dispatchers[0]?.closed).toBe(true);
  });

  it("cancels a hanging response body and closes its dispatcher on caller abort", async () => {
    let bodyCanceled = false;
    let bodyStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      bodyStarted = resolve;
    });
    const harness = createHarness({
      request: async () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                controller.enqueue(new Uint8Array([1, 2, 3]));
                bodyStarted?.();
              },
              cancel() {
                bodyCanceled = true;
              },
            },
            { highWaterMark: 0 },
          ),
        ),
    });
    const controller = new AbortController();
    const outcome = createSafeFetchForTesting(harness.deps)("https://jobs.example.com", {
      signal: controller.signal,
    }).catch((error: unknown) => error);

    await started;
    controller.abort(new DOMException("scan deadline reached", "AbortError"));
    await outcome;
    await Promise.resolve();

    expect(bodyCanceled).toBe(true);
    expect(harness.dispatchers[0]?.closed).toBe(true);
  });

  it("starts the 20-second timeout before DNS resolution and never connects after it expires", async () => {
    let scheduledDelay = 0;
    let resolveDns: ((addresses: string[]) => void) | undefined;
    let requested = false;
    const harness = createHarness({
      resolve: async () =>
        await new Promise<string[]>((resolve) => {
          resolveDns = resolve;
        }),
      request: async () => {
        requested = true;
        return new Response("too late");
      },
      scheduleTimeout: (callback, delay) => {
        scheduledDelay = delay;
        queueMicrotask(callback);
        return Symbol("timeout");
      },
      cancelTimeout: () => undefined,
    });

    const outcome = createSafeFetchForTesting(harness.deps)("https://jobs.example.com").catch(
      (error: unknown) => error,
    );
    await Promise.resolve();
    const delayBeforeDnsCompleted = scheduledDelay;
    resolveDns?.(["8.8.8.8"]);

    await expect(outcome).resolves.toMatchObject({ message: "network timeout" });
    expect(delayBeforeDnsCompleted).toBe(20_000);
    expect(requested).toBe(false);
    expect(harness.dispatchers).toHaveLength(0);
  });

  it("constrains the public HTTP port to credential-free GET requests", async () => {
    let resolutionCount = 0;
    const harness = createHarness({
      resolve: async () => {
        resolutionCount += 1;
        return ["8.8.8.8"];
      },
      request: async () => new Response("unused"),
    });
    const safeFetch = createSafeFetchForTesting(harness.deps);

    await expect(safeFetch("https://jobs.example.com", { method: "POST" })).rejects.toThrow(
      "GET requests only",
    );
    await expect(safeFetch("https://jobs.example.com", { body: "secret" })).rejects.toThrow(
      "request bodies are not allowed",
    );
    await expect(
      safeFetch("https://jobs.example.com", { headers: { authorization: "Bearer secret" } }),
    ).rejects.toThrow("credential headers are not allowed");
    await expect(
      safeFetch("https://jobs.example.com", { headers: { "x-api-key": "secret" } }),
    ).rejects.toThrow("request header is not allowed");
    expect(resolutionCount).toBe(0);
  });

  it("preserves final response metadata and bytes after bounded streaming", async () => {
    const harness = createHarness({
      request: async () =>
        new Response(new Uint8Array([0, 1, 2, 255]), {
          status: 201,
          statusText: "Created",
          headers: { "content-type": "application/octet-stream", "x-result": "ok" },
        }),
    });

    const response = await createSafeFetchForTesting(harness.deps)("https://jobs.example.com");

    expect(response.status).toBe(201);
    expect(response.statusText).toBe("Created");
    expect(response.headers.get("x-result")).toBe("ok");
    expect(response.url).toBe("https://jobs.example.com/");
    expect(response.redirected).toBe(false);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([0, 1, 2, 255]));
    expect(harness.dispatchers[0]?.closed).toBe(true);
  });

  it("reports the final redirected URL and removes stale encoded-body headers", async () => {
    let requestCount = 0;
    const harness = createHarness({
      request: async () => {
        requestCount += 1;
        if (requestCount === 1) {
          return new Response(null, {
            status: 302,
            headers: { location: "https://other.example/final" },
          });
        }
        return new Response("expanded payload", {
          headers: {
            "content-encoding": "gzip",
            "content-length": "2",
            "content-type": "text/plain",
            "x-result": "ok",
          },
        });
      },
    });

    const response = await createSafeFetchForTesting(harness.deps)(
      "https://jobs.example.com/start",
    );

    expect(await response.text()).toBe("expanded payload");
    expect(response.url).toBe("https://other.example/final");
    expect(response.redirected).toBe(true);
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("content-length")).toBeNull();
    expect(response.headers.get("content-type")).toBe("text/plain");
    expect(response.headers.get("x-result")).toBe("ok");
  });
});

describe("createPinnedConnectOptions", () => {
  it("keeps TLS SNI on the validated hostname while lookup returns only the chosen address", async () => {
    const options = createPinnedConnectOptions({
      url: new URL("https://jobs.example.com/openings"),
      hostname: "jobs.example.com",
      addresses: ["8.8.8.8"],
    });

    const lookup = await new Promise<{ address: string; family: number }>((resolve, reject) => {
      options.lookup("rebound.example.net", { all: false }, (error, address, family) => {
        if (error) {
          reject(error);
          return;
        }
        if (typeof address !== "string" || family === undefined) {
          reject(new Error("unexpected lookup result"));
          return;
        }
        resolve({ address, family });
      });
    });

    expect(options.servername).toBe("jobs.example.com");
    expect(lookup).toEqual({ address: "8.8.8.8", family: 4 });
  });

  it("pins an IPv6 address for lookup({ all: true }) while preserving hostname SNI", async () => {
    const options = createPinnedConnectOptions({
      url: new URL("https://jobs.example.com/openings"),
      hostname: "jobs.example.com",
      addresses: ["2606:4700:4700::1111"],
    });

    const lookup = await new Promise<Array<{ address: string; family: number }>>(
      (resolve, reject) => {
        options.lookup("rebound.example.net", { all: true }, (error, addresses) => {
          if (error) {
            reject(error);
            return;
          }
          if (!Array.isArray(addresses)) {
            reject(new Error("unexpected lookup result"));
            return;
          }
          resolve(addresses);
        });
      },
    );

    expect(options.servername).toBe("jobs.example.com");
    expect(lookup).toEqual([{ address: "2606:4700:4700::1111", family: 6 }]);
  });
});
