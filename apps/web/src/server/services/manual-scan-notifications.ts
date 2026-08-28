import { LIGHTWEIGHT_SCAN_BUDGET_MS } from "@job-monitor/core";
import type { ManualSourceScanResult } from "./source-management";

type ManualScanNotificationDependencies = {
  finalizeImmediateBatch(scanRunId: string): Promise<void>;
  processNotificationOutbox(now: Date, options: { signal: AbortSignal }): Promise<unknown>;
  now(): Date;
  signal: AbortSignal;
};

type ManualScanLifecycleDependencies = Omit<ManualScanNotificationDependencies, "signal"> & {
  runScan(signal: AbortSignal): Promise<ManualSourceScanResult>;
};

class ManualScanLifecycleDeadlineError extends Error {
  constructor() {
    super("Manual scan lifecycle deadline reached");
    this.name = "ManualScanLifecycleDeadlineError";
  }
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new ManualScanLifecycleDeadlineError();
}

async function runWithinLifecycle<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  if (signal.aborted) throw abortReason(signal);
  let rejectAbort: ((error: Error) => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const abort = (): void => rejectAbort?.(abortReason(signal));
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([Promise.resolve().then(operation), aborted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function finalizeManualScanNotifications(
  result: ManualSourceScanResult,
  dependencies: ManualScanNotificationDependencies,
): Promise<void> {
  if (result.outcome === "busy") return;
  await runWithinLifecycle(dependencies.signal, () =>
    dependencies.finalizeImmediateBatch(result.summary.scanRunId),
  );
  await runWithinLifecycle(dependencies.signal, () =>
    dependencies.processNotificationOutbox(dependencies.now(), {
      signal: dependencies.signal,
    }),
  );
}

export async function runManualScanLifecycle(
  dependencies: ManualScanLifecycleDependencies,
): Promise<ManualSourceScanResult> {
  const lifecycleController = new AbortController();
  const lifecycleTimer = setTimeout(
    () => lifecycleController.abort(new ManualScanLifecycleDeadlineError()),
    LIGHTWEIGHT_SCAN_BUDGET_MS,
  );
  try {
    const result = await runWithinLifecycle(lifecycleController.signal, () =>
      dependencies.runScan(lifecycleController.signal),
    );
    await finalizeManualScanNotifications(result, {
      finalizeImmediateBatch: dependencies.finalizeImmediateBatch,
      processNotificationOutbox: dependencies.processNotificationOutbox,
      now: dependencies.now,
      signal: lifecycleController.signal,
    });
    return result;
  } finally {
    clearTimeout(lifecycleTimer);
  }
}
