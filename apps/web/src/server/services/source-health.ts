import type { SourceStatus } from "@job-monitor/db";

export type HealthTransitionInput = {
  currentStatus: SourceStatus;
  consecutiveFailures: number;
  consecutiveBudgetFailures: number;
  outcome: "success" | "failure" | "policy" | "budget" | "neutral";
};

export type SourceHealthUpdate = {
  status: SourceStatus;
  consecutiveFailures: number;
  consecutiveBudgetFailures: number;
};

export function nextSourceHealth(input: HealthTransitionInput): SourceHealthUpdate {
  if (input.currentStatus === "paused") {
    return {
      status: "paused",
      consecutiveFailures: input.consecutiveFailures,
      consecutiveBudgetFailures: input.consecutiveBudgetFailures,
    };
  }
  if (input.outcome === "neutral") {
    return {
      status: input.currentStatus,
      consecutiveFailures: input.consecutiveFailures,
      consecutiveBudgetFailures: input.consecutiveBudgetFailures,
    };
  }
  if (input.outcome === "success") {
    return { status: "healthy", consecutiveFailures: 0, consecutiveBudgetFailures: 0 };
  }
  if (input.outcome === "policy") {
    return {
      status: "policy_blocked",
      consecutiveFailures: input.consecutiveFailures + 1,
      consecutiveBudgetFailures: 0,
    };
  }
  if (input.outcome === "budget") {
    const count = input.consecutiveBudgetFailures + 1;
    return {
      status: count >= 2 ? "cost_blocked" : "warning",
      consecutiveFailures: input.consecutiveFailures + 1,
      consecutiveBudgetFailures: count,
    };
  }
  const count = input.consecutiveFailures + 1;
  return {
    status: count >= 2 ? "failing" : "warning",
    consecutiveFailures: count,
    consecutiveBudgetFailures: 0,
  };
}
