import type { ScanStatus, SourceRuntime } from "@job-monitor/db";

export type BrowserRunCandidate = {
  id: string;
  runtime: SourceRuntime;
  status: ScanStatus;
  workflowDeadlineAt: Date;
  leaseExpiresAt: Date;
};

export type ReleasedStaleRunBatch = {
  scanRunId: string;
  newApplyNowJobIds: string[];
};

export type StaleRunPorts = {
  listBrowserRunCandidates(input: { now: Date }): Promise<BrowserRunCandidate[]>;
  /** Must atomically transition running -> partial and return accumulated IDs only to the winner. */
  finalizeRunPartial(input: {
    scanRunId: string;
    status: "partial";
    finishedAt: Date;
  }): Promise<{ finalized: boolean; newApplyNowJobIds: string[] }>;
};

export async function finalizeStaleRuns(input: {
  now: Date;
  ports: StaleRunPorts;
}): Promise<{ releasedBatches: ReleasedStaleRunBatch[] }> {
  const candidates = await input.ports.listBrowserRunCandidates({ now: input.now });
  const releasedBatches: ReleasedStaleRunBatch[] = [];

  for (const candidate of candidates) {
    if (
      candidate.runtime !== "github_actions" ||
      candidate.status !== "running" ||
      candidate.workflowDeadlineAt.getTime() > input.now.getTime() ||
      candidate.leaseExpiresAt.getTime() > input.now.getTime()
    ) {
      continue;
    }
    const result = await input.ports.finalizeRunPartial({
      scanRunId: candidate.id,
      status: "partial",
      finishedAt: input.now,
    });
    if (result.finalized) {
      releasedBatches.push({
        scanRunId: candidate.id,
        newApplyNowJobIds: [...new Set(result.newApplyNowJobIds)],
      });
    }
  }

  return { releasedBatches };
}
