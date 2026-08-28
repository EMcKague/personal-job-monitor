export const BROWSER_SOURCE_BUDGET_MS = 4 * 60_000;
export const BROWSER_SOURCE_INGEST_RESERVE_MS = 30_000;

export function browserSourceWorkBudgetMs(requestedBudgetMs: number): number {
  const totalBudgetMs = Math.min(requestedBudgetMs, BROWSER_SOURCE_BUDGET_MS);
  return Math.max(1, totalBudgetMs - BROWSER_SOURCE_INGEST_RESERVE_MS);
}

export const BROWSER_SOURCE_WORK_BUDGET_MS = browserSourceWorkBudgetMs(BROWSER_SOURCE_BUDGET_MS);
export const BROWSER_RUN_BUDGET_MS = 20 * 60_000;
export const BROWSER_COMPLETION_RESERVE_MS = 60_000;
export const BROWSER_WORK_BUDGET_MS = BROWSER_RUN_BUDGET_MS - BROWSER_COMPLETION_RESERVE_MS;
export const BROWSER_ASSIGNMENT_LEASE_MS = BROWSER_RUN_BUDGET_MS + BROWSER_COMPLETION_RESERVE_MS;
export const BROWSER_MAX_CONCURRENCY = 2;

export const LIGHTWEIGHT_SCAN_BUDGET_MS = 4 * 60_000;
export const LIGHTWEIGHT_SCAN_DURABLE_TAIL_RESERVE_MS = 30_000;

export function lightweightScanWorkBudgetMs(requestedBudgetMs: number): number {
  const totalBudgetMs = Math.min(requestedBudgetMs, LIGHTWEIGHT_SCAN_BUDGET_MS);
  const reserveMs = Math.min(
    LIGHTWEIGHT_SCAN_DURABLE_TAIL_RESERVE_MS,
    Math.floor(totalBudgetMs / 8),
  );
  return Math.max(1, totalBudgetMs - reserveMs);
}

export const LIGHTWEIGHT_SCAN_WORK_BUDGET_MS = lightweightScanWorkBudgetMs(
  LIGHTWEIGHT_SCAN_BUDGET_MS,
);
export const LIGHTWEIGHT_SOURCE_LEASE_MS = 5 * 60_000;
export const LIGHTWEIGHT_MAX_CONCURRENCY = 3;
