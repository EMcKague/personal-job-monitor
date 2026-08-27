import { describe, expect, it } from "vitest";
import { createScraperApiClient } from "./api-client";

const SOURCE_ID = "00000000-0000-4000-8000-000000000001";
const RUN_ID = "10000000-0000-4000-8000-000000000001";
const SECRET = "scraper-api-client-secret-for-tests";

const assignments = {
  scanRunId: RUN_ID,
  sources: [
    {
      id: SOURCE_ID,
      name: "Rendered board",
      url: "https://careers.example.com/jobs",
      adapterType: "playwright",
      adapterConfig: { itemSelector: ".job", titleSelector: ".title", urlSelector: "a" },
      leaseOwner: RUN_ID,
      budgetMs: 240_000,
    },
  ],
};

const result = {
  sourceId: SOURCE_ID,
  adapterVersion: "playwright-v1",
  startedAt: "2026-08-26T12:00:00.000Z",
  finishedAt: "2026-08-26T12:00:01.000Z",
  complete: true,
  emptyResultConfirmed: false,
  jobs: [],
  diagnostics: [],
};

const ingestResponse = {
  accepted: true,
  summary: {
    discovered: 0,
    updated: 0,
    inactivated: 0,
    reactivated: 0,
    newApplyNowJobIds: [],
    newGoalJobIds: [],
  },
};

const completeResponse = { finalized: true, notificationQueued: false };

function env(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    APP_URL: "https://monitor.example.com/nested/path",
    SCRAPER_INGEST_SECRET: SECRET,
    ...overrides,
  };
}

describe("protected scraper API client", () => {
  it("posts every shared wire request to the HTTPS app with one fresh 30-second timeout", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const timers: Array<{ callback: () => void; delay: number }> = [];
    const cleared: unknown[] = [];
    const responses = [assignments, ingestResponse, completeResponse];
    const client = createScraperApiClient(env(), {
      fetch: async (url, init) => {
        requests.push({ url: String(url), init: init ?? {} });
        return Response.json(responses.shift());
      },
      setTimeout: (callback, delay) => {
        timers.push({ callback, delay });
        return { timer: timers.length };
      },
      clearTimeout: (handle) => {
        cleared.push(handle);
      },
    });

    await expect(
      client.createRun({ trigger: "manual", requestedSourceId: SOURCE_ID }),
    ).resolves.toEqual(assignments);
    await expect(
      client.ingest({ scanRunId: RUN_ID, sourceId: SOURCE_ID, result }),
    ).resolves.toEqual(ingestResponse);
    await expect(
      client.complete({
        scanRunId: RUN_ID,
        finishedAt: "2026-08-26T12:00:02.000Z",
        workerSummary: { succeeded: 1, failed: 0, durationMs: 2_000 },
      }),
    ).resolves.toEqual(completeResponse);

    expect(
      requests.map(({ url, init }) => ({
        url,
        method: init.method,
        authorization: new Headers(init.headers).get("authorization"),
        contentType: new Headers(init.headers).get("content-type"),
        body: JSON.parse(String(init.body)) as unknown,
      })),
    ).toEqual([
      {
        url: "https://monitor.example.com/api/internal/scraper/sources",
        method: "POST",
        authorization: `Bearer ${SECRET}`,
        contentType: "application/json",
        body: { trigger: "manual", requestedSourceId: SOURCE_ID },
      },
      {
        url: "https://monitor.example.com/api/internal/scraper/ingest",
        method: "POST",
        authorization: `Bearer ${SECRET}`,
        contentType: "application/json",
        body: { scanRunId: RUN_ID, sourceId: SOURCE_ID, result },
      },
      {
        url: "https://monitor.example.com/api/internal/scraper/complete",
        method: "POST",
        authorization: `Bearer ${SECRET}`,
        contentType: "application/json",
        body: {
          scanRunId: RUN_ID,
          finishedAt: "2026-08-26T12:00:02.000Z",
          workerSummary: { succeeded: 1, failed: 0, durationMs: 2_000 },
        },
      },
    ]);
    expect(timers.map(({ delay }) => delay)).toEqual([30_000, 30_000, 30_000]);
    expect(new Set(requests.map(({ init }) => init.signal))).toHaveLength(3);
    expect(requests.every(({ init }) => init.signal instanceof AbortSignal)).toBe(true);
    expect(cleared).toEqual([{ timer: 1 }, { timer: 2 }, { timer: 3 }]);
  });

  it("requires only scraper environment fields and rejects HTTP before fetch", async () => {
    let fetchCount = 0;
    expect(() =>
      createScraperApiClient(env({ APP_URL: "http://monitor.example.com" }), {
        fetch: async () => {
          fetchCount += 1;
          return Response.json(assignments);
        },
      }),
    ).toThrow();
    expect(fetchCount).toBe(0);
  });

  it("aborts an individual request after exactly 30 seconds and clears its timer", async () => {
    let timeout: (() => void) | undefined;
    const cleared: unknown[] = [];
    const client = createScraperApiClient(env(), {
      fetch: async (_url, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        }),
      setTimeout: (callback, delay) => {
        expect(delay).toBe(30_000);
        timeout = callback;
        return "api-timer";
      },
      clearTimeout: (handle) => {
        cleared.push(handle);
      },
    });

    const pending = client.createRun({ trigger: "manual" });
    timeout?.();

    await expect(pending).rejects.toThrow("timed out");
    expect(cleared).toEqual(["api-timer"]);
  });

  it("keeps the 30-second timeout active through response-body validation", async () => {
    let timeout: (() => void) | undefined;
    let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const client = createScraperApiClient(env(), {
      fetch: async (_url, init) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            bodyController = controller;
            init?.signal?.addEventListener(
              "abort",
              () => controller.error(new DOMException("aborted", "AbortError")),
              { once: true },
            );
          },
        });
        return new Response(body, { headers: { "content-type": "application/json" } });
      },
      setTimeout: (callback, delay) => {
        expect(delay).toBe(30_000);
        timeout = callback;
        return "body-timer";
      },
      clearTimeout: () => undefined,
    });

    const pending = client.createRun({ trigger: "manual" });
    for (let index = 0; index < 4; index += 1) await Promise.resolve();
    expect(bodyController).toBeDefined();
    timeout?.();

    await expect(pending).rejects.toThrow("timed out");
  });

  it("validates every success response with the shared Zod contract", async () => {
    const malformed = [
      { scanRunId: "not-a-uuid", sources: [] },
      { accepted: true, summary: { discovered: -1 } },
      { finalized: "yes", notificationQueued: false },
    ];
    const client = createScraperApiClient(env(), {
      fetch: async () => Response.json(malformed.shift()),
    });

    await expect(client.createRun({ trigger: "manual" })).rejects.toThrow(
      "response validation failed",
    );
    await expect(client.ingest({ scanRunId: RUN_ID, sourceId: SOURCE_ID, result })).rejects.toThrow(
      "response validation failed",
    );
    await expect(
      client.complete({
        scanRunId: RUN_ID,
        finishedAt: "2026-08-26T12:00:02.000Z",
        workerSummary: { succeeded: 1, failed: 0, durationMs: 2_000 },
      }),
    ).rejects.toThrow("response validation failed");
  });

  it("reports non-2xx status with a 500-character sanitized excerpt", async () => {
    const reflected = `prefix ${SECRET} ${"x".repeat(700)} ${SECRET}`;
    const client = createScraperApiClient(env(), {
      fetch: async () => new Response(reflected, { status: 503 }),
    });

    const error = await client.createRun({ trigger: "manual" }).catch((value: unknown) => value);

    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ status: 503 });
    expect(String(error)).toContain("503");
    expect(String(error)).not.toContain(SECRET);
    expect((error as { excerpt: string }).excerpt.length).toBeLessThanOrEqual(500);
  });

  it("links a caller deadline into one request and removes it after the body settles", async () => {
    const caller = new AbortController();
    let requestSignal: AbortSignal | null | undefined;
    let resolveFetch!: (response: Response) => void;
    const client = createScraperApiClient(env(), {
      fetch: async (_url, init) => {
        requestSignal = init?.signal;
        return await new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        });
      },
    });

    const pending = client.createRun({ trigger: "manual" }, { signal: caller.signal });
    for (let index = 0; index < 4; index += 1) await Promise.resolve();
    caller.abort(new DOMException("worker deadline", "AbortError"));
    await Promise.resolve();
    const abortedWithCaller = requestSignal?.aborted;
    resolveFetch(Response.json(assignments));
    await pending.catch(() => undefined);

    expect(abortedWithCaller).toBe(true);
  });
});
