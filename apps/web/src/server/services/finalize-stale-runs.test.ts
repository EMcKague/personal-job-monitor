import { describe, expect, it } from "vitest";
import {
  finalizeStaleRuns,
  type BrowserRunCandidate,
  type StaleRunPorts,
} from "./finalize-stale-runs";

const NOW = new Date("2026-08-26T18:00:00.000Z");

function run(overrides: Partial<BrowserRunCandidate> = {}): BrowserRunCandidate {
  return {
    id: "30000000-0000-4000-8000-000000000001",
    runtime: "github_actions",
    status: "running",
    workflowDeadlineAt: new Date("2026-08-26T17:59:00.000Z"),
    leaseExpiresAt: new Date("2026-08-26T17:58:00.000Z"),
    ...overrides,
  };
}

function fakePorts(candidates: BrowserRunCandidate[]) {
  const finalized = new Set<string>();
  const calls: Array<{ scanRunId: string; status: "partial"; finishedAt: Date }> = [];
  const ports: StaleRunPorts = {
    listBrowserRunCandidates: async () => candidates,
    finalizeRunPartial: async ({ scanRunId, status, finishedAt }) => {
      calls.push({ scanRunId, status, finishedAt });
      if (finalized.has(scanRunId)) return { finalized: false, newApplyNowJobIds: [] };
      finalized.add(scanRunId);
      return {
        finalized: true,
        newApplyNowJobIds: [
          "40000000-0000-4000-8000-000000000001",
          "40000000-0000-4000-8000-000000000002",
        ],
      };
    },
  };
  return { ports, calls };
}

describe("finalizeStaleRuns", () => {
  it("finalizes only running browser runs whose workflow and lease deadlines both expired", async () => {
    const expired = run();
    const workflowLive = run({
      id: "30000000-0000-4000-8000-000000000002",
      workflowDeadlineAt: new Date("2026-08-26T18:01:00.000Z"),
    });
    const leaseLive = run({
      id: "30000000-0000-4000-8000-000000000003",
      leaseExpiresAt: new Date("2026-08-26T18:01:00.000Z"),
    });
    const terminal = run({
      id: "30000000-0000-4000-8000-000000000004",
      status: "complete",
    });
    const lightweight = run({
      id: "30000000-0000-4000-8000-000000000005",
      runtime: "vercel",
    });
    const fake = fakePorts([expired, workflowLive, leaseLive, terminal, lightweight]);

    const result = await finalizeStaleRuns({ now: NOW, ports: fake.ports });

    expect(fake.calls).toEqual([{ scanRunId: expired.id, status: "partial", finishedAt: NOW }]);
    expect(result).toEqual({
      releasedBatches: [
        {
          scanRunId: expired.id,
          newApplyNowJobIds: [
            "40000000-0000-4000-8000-000000000001",
            "40000000-0000-4000-8000-000000000002",
          ],
        },
      ],
    });
  });

  it("releases an expired run's accumulated IDs exactly once", async () => {
    const expired = run();
    const fake = fakePorts([expired]);

    const first = await finalizeStaleRuns({ now: NOW, ports: fake.ports });
    const second = await finalizeStaleRuns({ now: NOW, ports: fake.ports });

    expect(first.releasedBatches).toHaveLength(1);
    expect(second.releasedBatches).toEqual([]);
    expect(fake.calls).toEqual([
      { scanRunId: expired.id, status: "partial", finishedAt: NOW },
      { scanRunId: expired.id, status: "partial", finishedAt: NOW },
    ]);
  });
});
