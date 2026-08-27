import type { ManualSourceScanResult } from "./source-management";

type ManualScanNotificationDependencies = {
  finalizeImmediateBatch(scanRunId: string): Promise<void>;
  processNotificationOutbox(now: Date): Promise<unknown>;
  now(): Date;
};

export async function finalizeManualScanNotifications(
  result: ManualSourceScanResult,
  dependencies: ManualScanNotificationDependencies,
): Promise<void> {
  if (result.outcome === "busy") return;
  await dependencies.finalizeImmediateBatch(result.summary.scanRunId);
  await dependencies.processNotificationOutbox(dependencies.now());
}
