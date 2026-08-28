import type { SourceStatus } from "@job-monitor/db";

const labels: Record<SourceStatus, string> = {
  healthy: "Healthy",
  warning: "Warning",
  failing: "Failing",
  unsupported: "Unsupported",
  policy_blocked: "Policy blocked",
  cost_blocked: "Cost blocked",
  paused: "Paused",
};

export function HealthBadge({ status }: { status: SourceStatus }) {
  return <span className={`health-badge health-${status}`}>{labels[status]}</span>;
}
