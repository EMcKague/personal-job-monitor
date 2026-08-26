import type { ScrapeResult, SourceConfig } from "@job-monitor/core";

export type AdapterDetection = {
  adapterType: string;
  confidence: "high" | "medium" | "low";
  adapterConfig: Record<string, unknown>;
};

export interface SourceAdapter {
  readonly adapterType: string;
  readonly version: string;
  detect(input: { url: string; html?: string }): Promise<AdapterDetection | null>;
  scrape(source: SourceConfig): Promise<ScrapeResult>;
}
