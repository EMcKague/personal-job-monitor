import { describe, expect, it } from "vitest";
import { nextSourceHealth } from "./source-health";

describe("nextSourceHealth", () => {
  it("moves a healthy source to warning after one ordinary failure", () => {
    expect(
      nextSourceHealth({
        currentStatus: "healthy",
        consecutiveFailures: 0,
        consecutiveBudgetFailures: 0,
        outcome: "failure",
      }),
    ).toEqual({
      status: "warning",
      consecutiveFailures: 1,
      consecutiveBudgetFailures: 0,
    });
  });

  it("moves a warning source to failing after a second ordinary failure", () => {
    expect(
      nextSourceHealth({
        currentStatus: "warning",
        consecutiveFailures: 1,
        consecutiveBudgetFailures: 0,
        outcome: "failure",
      }),
    ).toEqual({
      status: "failing",
      consecutiveFailures: 2,
      consecutiveBudgetFailures: 0,
    });
  });

  it("restores healthy and resets both counters after success", () => {
    expect(
      nextSourceHealth({
        currentStatus: "failing",
        consecutiveFailures: 4,
        consecutiveBudgetFailures: 1,
        outcome: "success",
      }),
    ).toEqual({
      status: "healthy",
      consecutiveFailures: 0,
      consecutiveBudgetFailures: 0,
    });
  });

  it("marks a source cost blocked after two consecutive budget failures", () => {
    expect(
      nextSourceHealth({
        currentStatus: "warning",
        consecutiveFailures: 1,
        consecutiveBudgetFailures: 1,
        outcome: "budget",
      }),
    ).toEqual({
      status: "cost_blocked",
      consecutiveFailures: 2,
      consecutiveBudgetFailures: 2,
    });
  });

  it("leaves a paused source and its counters unchanged", () => {
    expect(
      nextSourceHealth({
        currentStatus: "paused",
        consecutiveFailures: 3,
        consecutiveBudgetFailures: 1,
        outcome: "success",
      }),
    ).toEqual({
      status: "paused",
      consecutiveFailures: 3,
      consecutiveBudgetFailures: 1,
    });
  });

  it("marks a source policy blocked immediately", () => {
    expect(
      nextSourceHealth({
        currentStatus: "healthy",
        consecutiveFailures: 0,
        consecutiveBudgetFailures: 1,
        outcome: "policy",
      }),
    ).toEqual({
      status: "policy_blocked",
      consecutiveFailures: 1,
      consecutiveBudgetFailures: 0,
    });
  });

  it("preserves health and both counters for global queue pressure", () => {
    expect(
      nextSourceHealth({
        currentStatus: "warning",
        consecutiveFailures: 1,
        consecutiveBudgetFailures: 1,
        outcome: "neutral",
      }),
    ).toEqual({
      status: "warning",
      consecutiveFailures: 1,
      consecutiveBudgetFailures: 1,
    });
  });
});
