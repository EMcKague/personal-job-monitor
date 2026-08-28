import { afterEach, describe, expect, it, vi } from "vitest";
import { createResendSender } from "./resend-sender";

const message = {
  from: "Job Watch <jobs@example.com>",
  to: "owner@example.com",
  subject: "2 new job matches",
  html: "<p>Two jobs</p>",
  text: "Two jobs",
  idempotencyKey: "immediate:scan-1:digest-1",
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Resend cancellation contract", () => {
  it("forwards the caller signal through the pinned real SDK to fetch", async () => {
    let requestSignal: AbortSignal | null | undefined;
    let markFetchStarted: (() => void) | undefined;
    const fetchStarted = new Promise<void>((resolve) => {
      markFetchStarted = resolve;
    });
    const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      requestSignal = init?.signal;
      markFetchStarted?.();
      return new Promise<Response>((_resolve, reject) => {
        requestSignal?.addEventListener(
          "abort",
          () => reject(requestSignal?.reason ?? new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
    });
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();

    const sending = createResendSender("re_test").send(message, { signal: controller.signal });
    await fetchStarted;
    expect(requestSignal).toBe(controller.signal);

    controller.abort(new DOMException("Deadline reached", "AbortError"));

    await expect(sending).rejects.toMatchObject({
      code: "application_error",
      retryable: true,
    });
    expect(requestSignal?.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
  });
});
