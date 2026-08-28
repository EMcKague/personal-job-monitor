import type { IngestSummary, ScrapeResult } from "@job-monitor/core";
import {
  BrowserIngestionConflictError,
  ingestBrowserScrapeOutcome,
  recordBrowserScrapeFailure,
  type BrowserScrapeOutcomeInput,
  type BrowserScrapeSettlement,
  type Database,
} from "@job-monitor/db";
import { nextSourceHealth } from "./source-health";

export type BrowserIngestionInput = Omit<BrowserScrapeOutcomeInput, "transitionHealth">;

export type BrowserIngestionOperations = {
  ingestAccepted(db: Database, input: BrowserScrapeOutcomeInput): Promise<BrowserScrapeSettlement>;
  recordFailure(db: Database, input: BrowserScrapeOutcomeInput): Promise<BrowserScrapeSettlement>;
};

const productionOperations: BrowserIngestionOperations = {
  ingestAccepted: ingestBrowserScrapeOutcome,
  recordFailure: recordBrowserScrapeFailure,
};

class PreviouslyFailedBrowserIngestionError extends Error {
  constructor() {
    super("browser ingestion already has a terminal failure");
    this.name = "PreviouslyFailedBrowserIngestionError";
  }
}

function acceptedSummary(settlement: BrowserScrapeSettlement): IngestSummary {
  if (settlement.outcome === "accepted") return settlement.summary;
  throw new PreviouslyFailedBrowserIngestionError();
}

export async function processBrowserScrapeResult(
  db: Database,
  input: {
    scanRunId: string;
    sourceId: string;
    result: ScrapeResult;
    observedAt: Date;
  },
  operations: BrowserIngestionOperations = productionOperations,
): Promise<IngestSummary> {
  const repositoryInput: BrowserScrapeOutcomeInput = {
    ...input,
    transitionHealth: nextSourceHealth,
  };
  let ingestionError: unknown;
  try {
    return acceptedSummary(await operations.ingestAccepted(db, repositoryInput));
  } catch (error) {
    if (error instanceof BrowserIngestionConflictError) throw error;
    ingestionError = error;
  }

  try {
    const terminal = await operations.recordFailure(db, repositoryInput);
    if (terminal.outcome === "accepted") return terminal.summary;
  } catch (error) {
    if (error instanceof BrowserIngestionConflictError) throw error;
    throw ingestionError;
  }
  throw ingestionError;
}
