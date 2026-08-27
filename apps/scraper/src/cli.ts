import { fileURLToPath } from "node:url";
import { BrowserSourcesRequestSchema, type WorkerSummary } from "@job-monitor/core";
import { chromium, type Browser } from "playwright";
import { createScraperApiClient, type ScraperApiClient } from "./api-client";
import { scrapeBrowserSourceWithSignal } from "./browser-adapter";
import { runBrowserScan, type RunBrowserScanInput } from "./run";

export type CliArguments = { sourceId?: string };

export type CliDependencies = {
  launchBrowser(): Promise<Browser>;
  createApiClient(env: NodeJS.ProcessEnv): ScraperApiClient;
  runScan(input: RunBrowserScanInput): Promise<WorkerSummary>;
  logError(message: string): void;
};

const productionDependencies: CliDependencies = {
  launchBrowser: () =>
    chromium.launch({
      headless: true,
      args: [
        "--disable-features=WebTransport,WebTransportDeveloperMode",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      ],
    }),
  createApiClient: createScraperApiClient,
  runScan: runBrowserScan,
  logError: (message) => console.error(message),
};

export function parseCliArguments(args: string[]): CliArguments {
  let sourceId: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    let value: string | undefined;
    if (argument === "--source-id") {
      value = args[index + 1];
      index += 1;
    } else if (argument?.startsWith("--source-id=")) {
      value = argument.slice("--source-id=".length);
    } else {
      throw new Error("Invalid browser scan arguments");
    }
    if (sourceId !== undefined || value === undefined || value === "") {
      throw new Error("Invalid browser scan arguments");
    }
    const parsed = BrowserSourcesRequestSchema.safeParse({
      trigger: "manual",
      requestedSourceId: value,
    });
    if (!parsed.success) throw new Error("Invalid browser scan arguments");
    sourceId = parsed.data.requestedSourceId;
  }
  return sourceId === undefined ? {} : { sourceId };
}

export function resolveCliTrigger(
  env: NodeJS.ProcessEnv,
  sourceId: string | undefined,
): "schedule" | "manual" {
  void sourceId;
  return env.GITHUB_EVENT_NAME === "schedule" ? "schedule" : "manual";
}

export async function runCli(
  args: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  dependencies: CliDependencies = productionDependencies,
): Promise<number> {
  let browser: Browser | undefined;
  let exitCode = 1;
  try {
    const parsed = parseCliArguments(args);
    const trigger = resolveCliTrigger(env, parsed.sourceId);
    if (trigger === "schedule" && parsed.sourceId !== undefined) {
      throw new Error("Scheduled scans cannot be narrowed to one source");
    }
    const api = dependencies.createApiClient(env);
    browser = await dependencies.launchBrowser();
    await dependencies.runScan({
      trigger,
      ...(parsed.sourceId === undefined ? {} : { requestedSourceId: parsed.sourceId }),
      api,
      scrape: (assignment, signal) => scrapeBrowserSourceWithSignal(browser!, assignment, signal),
    });
    exitCode = 0;
  } catch {
    dependencies.logError("Browser scan failed.");
  } finally {
    if (browser !== undefined) {
      try {
        await browser.close();
      } catch {
        dependencies.logError("Browser cleanup failed.");
        exitCode = 1;
      }
    }
  }
  return exitCode;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await runCli();
}
