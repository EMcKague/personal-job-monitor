import { render } from "@react-email/render";
import { describe, expect, it } from "vitest";
import { DailyDigestEmail } from "./daily-digest-email";

const emptyDigest = {
  generatedAt: "2026-08-27T00:10:00Z",
  window: {
    from: "2026-08-26T00:10:00Z",
    to: "2026-08-27T00:10:00Z",
    denverLocalDate: "2026-08-26",
  },
  applyNowJobs: [],
  goalJobs: [],
  inactivatedJobs: [],
  sourceHealth: {
    healthy: 4,
    warning: 2,
    failing: 1,
    unsupported: 3,
    policy_blocked: 1,
    cost_blocked: 2,
    paused: 1,
  },
  unhealthySources: [],
  dashboardUrl: "https://monitor.example.com",
} as const;

describe("DailyDigestEmail", () => {
  it("renders an empty-state digest and every source health total in HTML and text", async () => {
    const component = <DailyDigestEmail {...emptyDigest} />;
    const [html, text] = await Promise.all([
      render(component),
      render(component, { plainText: true }),
    ]);

    expect(html).toContain("No new jobs");
    expect(text).toContain("NO NEW JOBS");
    for (const output of [html, text]) {
      expect(output).toContain("Healthy: 4");
      expect(output).toContain("Warning: 2");
      expect(output).toContain("Failing: 1");
      expect(output).toContain("Unsupported: 3");
      expect(output).toContain("Policy blocked: 1");
      expect(output).toContain("Cost blocked: 2");
      expect(output).toContain("Paused: 1");
      expect(output).toContain(emptyDigest.dashboardUrl);
    }
  });
});
