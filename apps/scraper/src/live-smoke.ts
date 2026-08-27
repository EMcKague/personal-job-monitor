import { lookup } from "node:dns/promises";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  createAshbyAdapter,
  createGreenhouseAdapter,
  createLeverAdapter,
  createSafeFetch,
  createStaticHtmlAdapter,
  detectSource,
  type SourceAdapter,
} from "@job-monitor/adapters";
import type { DetectionResult } from "@job-monitor/adapters";
import {
  ScrapeResultSchema,
  validatePublicHttpsUrl,
  type ResolveHost,
  type ScrapeResult,
  type ValidatedUrl,
} from "@job-monitor/core";
import { chromium, type Browser } from "playwright";
import { scrapeBrowserSourceWithSignal } from "./browser-adapter";

const LIVE_SMOKE_BUDGET_MS = 8 * 60_000;

export type LiveSmokeSummary = {
  trigger: "live_smoke";
  adapterType: string;
  runtime: "vercel" | "github_actions" | "unclassified";
  completionState: "complete" | "incomplete" | "unsupported" | "failed";
  jobCount: number;
  diagnosticCategories: string[];
};

export type LiveSmokeProbeDependencies = {
  validateUrl(input: string): Promise<ValidatedUrl>;
  detect(input: string): Promise<DetectionResult>;
  scrape(input: {
    sourceId: string;
    url: string;
    detection: DetectionResult;
    signal: AbortSignal;
  }): Promise<ScrapeResult>;
};

export type LiveSmokeRuntime = {
  probe(sourceUrl: string): Promise<LiveSmokeSummary>;
  close(): Promise<void>;
};

export type LiveSmokeCliDependencies = {
  createRuntime(): LiveSmokeRuntime;
  log(message: string): void;
  logError(message: string): void;
};

export function parseLiveSmokeArguments(args: string[]): { sourceUrl: string } {
  let sourceUrl: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    let value: string | undefined;
    if (argument === "--source-url") {
      value = args[index + 1];
      index += 1;
    } else if (argument?.startsWith("--source-url=")) {
      value = argument.slice("--source-url=".length);
    } else {
      throw new Error("Invalid live smoke arguments");
    }
    if (sourceUrl !== undefined || value === undefined || value.trim() === "") {
      throw new Error("Invalid live smoke arguments");
    }
    sourceUrl = value.trim();
  }
  if (sourceUrl === undefined) throw new Error("Invalid live smoke arguments");
  return { sourceUrl };
}

function categories(values: readonly { category: string }[]): string[] {
  return [...new Set(values.map(({ category }) => category))].sort();
}

function failedSummary(category: "policy_disallowed" | "unexpected_error"): LiveSmokeSummary {
  return {
    trigger: "live_smoke",
    adapterType: "unclassified",
    runtime: "unclassified",
    completionState: "failed",
    jobCount: 0,
    diagnosticCategories: [category],
  };
}

export async function probeLiveSource(
  sourceUrl: string,
  dependencies: LiveSmokeProbeDependencies,
): Promise<LiveSmokeSummary> {
  let validated: ValidatedUrl;
  try {
    validated = await dependencies.validateUrl(sourceUrl);
  } catch {
    return failedSummary("policy_disallowed");
  }
  const url = validated.url.toString();
  const detection = await dependencies.detect(url);
  if (detection.adapterType === "unsupported") {
    return {
      trigger: "live_smoke",
      adapterType: detection.adapterType,
      runtime: detection.runtime,
      completionState: "unsupported",
      jobCount: 0,
      diagnosticCategories: categories(detection.diagnostics),
    };
  }
  const sourceId = randomUUID();
  const result = ScrapeResultSchema.safeParse(
    await dependencies.scrape({
      sourceId,
      url,
      detection,
      signal: AbortSignal.timeout(LIVE_SMOKE_BUDGET_MS),
    }),
  );
  if (!result.success || result.data.sourceId !== sourceId) {
    return {
      trigger: "live_smoke",
      adapterType: detection.adapterType,
      runtime: detection.runtime,
      completionState: "incomplete",
      jobCount: 0,
      diagnosticCategories: ["payload_invalid"],
    };
  }
  return {
    trigger: "live_smoke",
    adapterType: detection.adapterType,
    runtime: detection.runtime,
    completionState: result.data.complete ? "complete" : "incomplete",
    jobCount: result.data.jobs.length,
    diagnosticCategories: categories(result.data.diagnostics),
  };
}

const resolvePublicHost: ResolveHost = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map(({ address }) => address);

function adapterMap(fetch: ReturnType<typeof createSafeFetch>): Map<string, SourceAdapter> {
  const adapters = [
    createGreenhouseAdapter(fetch),
    createLeverAdapter(fetch),
    createAshbyAdapter(fetch),
    createStaticHtmlAdapter(fetch),
  ];
  return new Map(adapters.map((adapter) => [adapter.adapterType, adapter]));
}

function createProductionRuntime(): LiveSmokeRuntime {
  const safeFetch = createSafeFetch({ resolve: resolvePublicHost });
  const adapters = adapterMap(safeFetch);
  let browser: Browser | undefined;
  return {
    probe: (sourceUrl) =>
      probeLiveSource(sourceUrl, {
        validateUrl: (url) => validatePublicHttpsUrl(url, resolvePublicHost),
        detect: (url) => detectSource({ url, fetch: safeFetch }),
        scrape: async ({ sourceId, url, detection, signal }) => {
          if (detection.adapterType === "playwright") {
            browser ??= await chromium.launch({
              headless: true,
              args: [
                "--disable-features=WebTransport,WebTransportDeveloperMode",
                "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
              ],
            });
            return scrapeBrowserSourceWithSignal(
              browser,
              {
                id: sourceId,
                name: "Live smoke source",
                url,
                adapterType: detection.adapterType,
                adapterConfig: detection.adapterConfig,
                leaseOwner: "live-smoke",
                budgetMs: 240_000,
              },
              signal,
            );
          }
          const adapter = adapters.get(detection.adapterType);
          if (!adapter) throw new Error("Unsupported live smoke adapter");
          return adapter.scrape({
            id: sourceId,
            name: "Live smoke source",
            url,
            adapterType: detection.adapterType,
            adapterConfig: detection.adapterConfig,
          });
        },
      }),
    async close() {
      await browser?.close();
    },
  };
}

const productionDependencies: LiveSmokeCliDependencies = {
  createRuntime: createProductionRuntime,
  log: (message) => console.log(message),
  logError: (message) => console.error(message),
};

export async function runLiveSmoke(
  args: string[] = process.argv.slice(2),
  dependencies: LiveSmokeCliDependencies = productionDependencies,
): Promise<number> {
  let runtime: LiveSmokeRuntime | undefined;
  let summary = failedSummary("unexpected_error");
  let exitCode = 1;
  try {
    const { sourceUrl } = parseLiveSmokeArguments(args);
    runtime = dependencies.createRuntime();
    summary = await runtime.probe(sourceUrl);
    exitCode = summary.completionState === "complete" ? 0 : 1;
  } catch {
    summary = failedSummary("unexpected_error");
    exitCode = 1;
  } finally {
    if (runtime) {
      try {
        await runtime.close();
      } catch {
        summary = failedSummary("unexpected_error");
        exitCode = 1;
      }
    }
  }
  const output = JSON.stringify(summary);
  if (exitCode === 0) dependencies.log(output);
  else dependencies.logError(output);
  return exitCode;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await runLiveSmoke();
}
