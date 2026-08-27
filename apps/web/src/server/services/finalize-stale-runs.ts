export type StaleRunPorts = {
  /** Returns possible stale runs; the database finalizer remains authoritative. */
  listCandidateRunIds(input: { now: Date }): Promise<string[]>;
  /**
   * Atomically rechecks staleness, transitions running -> partial, and stages the
   * deterministic immediate outbox. Only the transaction winner returns finalized.
   */
  finalizeStaleBrowserRun(input: {
    scanRunId: string;
    now: Date;
  }): Promise<{ finalized: boolean; outboxId: string | null }>;
};

export async function finalizeStaleRuns(input: {
  now: Date;
  ports: StaleRunPorts;
}): Promise<{ finalizedRunIds: string[]; queuedOutboxIds: string[] }> {
  const candidateIds = await input.ports.listCandidateRunIds({ now: input.now });
  const finalizedRunIds: string[] = [];
  const queuedOutboxIds: string[] = [];

  for (const scanRunId of candidateIds) {
    const result = await input.ports.finalizeStaleBrowserRun({ scanRunId, now: input.now });
    if (!result.finalized) continue;

    finalizedRunIds.push(scanRunId);
    if (result.outboxId) queuedOutboxIds.push(result.outboxId);
  }

  return { finalizedRunIds, queuedOutboxIds };
}
