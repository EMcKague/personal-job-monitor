import { describe, expect, it, vi } from "vitest";
import { finalizeManualScanNotifications } from "./manual-scan-notifications";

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
      });

      expect(finalizeImmediateBatch).toHaveBeenCalledWith(scanRunId);
      expect(processNotificationOutbox).toHaveBeenCalledWith(now);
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
    });

    expect(finalizeImmediateBatch).not.toHaveBeenCalled();
    expect(processNotificationOutbox).not.toHaveBeenCalled();
  });
});
