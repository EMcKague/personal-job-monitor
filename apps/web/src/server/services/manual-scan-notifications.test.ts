import { LIGHTWEIGHT_SCAN_BUDGET_MS } from "@job-monitor/core";
import { describe, expect, it, vi } from "vitest";
import {
  finalizeManualScanNotifications,
  runManualScanLifecycle,
} from "./manual-scan-notifications";

const scanRunId = "10000000-0000-4000-8000-000000000001";
const now = new Date("2026-08-28T00:15:00.000Z");

function result(outcome: "busy" | "failed" | "succeeded") {
  return {
    outcome,
    summary: {
      scanRunId,
      skipped: outcome === "busy",
      sourcesSucceeded: outcome === "succeeded" ? 1 : 0,
      sourcesFailed: outcome === "failed" ? 1 : 0,
      newApplyNowJobIds: [],
      newGoalJobIds: [],
    },
  } as const;
}

describe("manual scan notification finalization", () => {
  it.each(["succeeded", "failed"] as const)(
    "finalizes and drains the outbox after a terminal %s scan",
    async (outcome) => {
      const finalizeImmediateBatch = vi.fn(async () => undefined);
      const processNotificationOutbox = vi.fn(async () => ({
        claimed: 1,
        delivered: 1,
        failed: 0,
      }));

      await finalizeManualScanNotifications(result(outcome), {
        finalizeImmediateBatch,
        processNotificationOutbox,
        now: () => now,
        signal: new AbortController().signal,
      });

      expect(finalizeImmediateBatch).toHaveBeenCalledWith(scanRunId);
      expect(processNotificationOutbox).toHaveBeenCalledWith(now, {
        signal: expect.any(AbortSignal),
      });
    },
  );

  it("does not create or send a batch for a busy duplicate run", async () => {
    const finalizeImmediateBatch = vi.fn(async () => undefined);
    const processNotificationOutbox = vi.fn(async () => ({
      claimed: 0,
      delivered: 0,
      failed: 0,
    }));

    await finalizeManualScanNotifications(result("busy"), {
      finalizeImmediateBatch,
      processNotificationOutbox,
      now: () => now,
      signal: new AbortController().signal,
    });

    expect(finalizeImmediateBatch).not.toHaveBeenCalled();
    expect(processNotificationOutbox).not.toHaveBeenCalled();
  });

  it("aborts a hanging outbox drain with the shared lightweight lifecycle signal", async () => {
    const controller = new AbortController();
    const finalizeImmediateBatch = vi.fn(async () => undefined);
    let markOutboxStarted: (() => void) | undefined;
    const outboxStarted = new Promise<void>((resolve) => {
      markOutboxStarted = resolve;
    });
    const processNotificationOutbox = vi.fn(async () => {
      markOutboxStarted?.();
      return new Promise<never>(() => undefined);
    });
    let settled: "pending" | "resolved" | "rejected" = "pending";

    const running = finalizeManualScanNotifications(result("succeeded"), {
      finalizeImmediateBatch,
      processNotificationOutbox,
      now: () => now,
      signal: controller.signal,
    });
    void running.then(
      () => {
        settled = "resolved";
      },
      () => {
        settled = "rejected";
      },
    );
    await outboxStarted;
    expect(processNotificationOutbox).toHaveBeenCalledOnce();

    controller.abort(new Error("manual lifecycle deadline reached"));
    for (let index = 0; index < 4; index += 1) await Promise.resolve();

    expect(settled).toBe("rejected");
    expect(processNotificationOutbox).toHaveBeenCalledWith(now, {
      signal: controller.signal,
    });
  });

  it("uses one 240-second lifecycle across the scan and notification tail", async () => {
    vi.useFakeTimers();
    try {
      let lifecycleSignal: AbortSignal | undefined;
      const runScan = vi.fn(
        async (signal: AbortSignal) =>
          new Promise<ReturnType<typeof result>>((resolve) => {
            lifecycleSignal = signal;
            setTimeout(() => resolve(result("succeeded")), LIGHTWEIGHT_SCAN_BUDGET_MS - 100);
          }),
      );
      const finalizeImmediateBatch = vi.fn(async () => undefined);
      const processNotificationOutbox = vi.fn(async () => new Promise<never>(() => undefined));

      const running = runManualScanLifecycle({
        runScan,
        finalizeImmediateBatch,
        processNotificationOutbox,
        now: () => now,
      });
      await vi.advanceTimersByTimeAsync(LIGHTWEIGHT_SCAN_BUDGET_MS - 100);
      expect(finalizeImmediateBatch).toHaveBeenCalledWith(scanRunId);
      expect(processNotificationOutbox).toHaveBeenCalledWith(now, {
        signal: lifecycleSignal,
      });

      const rejected = expect(running).rejects.toThrow("Manual scan lifecycle deadline reached");
      await vi.advanceTimersByTimeAsync(100);
      await rejected;
      expect(lifecycleSignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
