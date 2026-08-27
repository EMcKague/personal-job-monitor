import { describe, expect, it } from "vitest";
import { finalizeStaleRuns, type StaleRunPorts } from "./finalize-stale-runs";

const NOW = new Date("2026-08-26T18:00:00.000Z");
const RUN_IDS = [
  "30000000-0000-4000-8000-000000000001",
  "30000000-0000-4000-8000-000000000002",
] as const;

function fakePorts(candidateIds: string[]) {
  const finalized = new Set<string>();
  const calls: Array<{ scanRunId: string; now: Date }> = [];
  const ports: StaleRunPorts = {
    listCandidateRunIds: async () => candidateIds,
    finalizeStaleBrowserRun: async (input) => {
      calls.push(input);
      if (finalized.has(input.scanRunId)) {
        return { finalized: false, outboxId: null };
      }
      finalized.add(input.scanRunId);
      return { finalized: true, outboxId: `outbox-${input.scanRunId}` };
    },
  };
  return { ports, calls };
}

describe("finalizeStaleRuns", () => {
  it("delegates every candidate to the atomic database fence and returns durable outbox IDs", async () => {
    const fake = fakePorts([...RUN_IDS]);

    const result = await finalizeStaleRuns({ now: NOW, ports: fake.ports });

    expect(fake.calls).toEqual(RUN_IDS.map((scanRunId) => ({ scanRunId, now: NOW })));
    expect(result).toEqual({
      finalizedRunIds: [...RUN_IDS],
      queuedOutboxIds: RUN_IDS.map((id) => `outbox-${id}`),
    });
  });

  it("reports a candidate only once when repeated maintenance calls lose the atomic fence", async () => {
    const fake = fakePorts([RUN_IDS[0]]);

    const first = await finalizeStaleRuns({ now: NOW, ports: fake.ports });
    const second = await finalizeStaleRuns({ now: NOW, ports: fake.ports });

    expect(first).toEqual({
      finalizedRunIds: [RUN_IDS[0]],
      queuedOutboxIds: [`outbox-${RUN_IDS[0]}`],
    });
    expect(second).toEqual({ finalizedRunIds: [], queuedOutboxIds: [] });
  });

  it("finalizes an empty-match run without fabricating an outbox", async () => {
    const ports: StaleRunPorts = {
      listCandidateRunIds: async () => [RUN_IDS[0]],
      finalizeStaleBrowserRun: async () => ({ finalized: true, outboxId: null }),
    };

    await expect(finalizeStaleRuns({ now: NOW, ports })).resolves.toEqual({
      finalizedRunIds: [RUN_IDS[0]],
      queuedOutboxIds: [],
    });
  });
});
