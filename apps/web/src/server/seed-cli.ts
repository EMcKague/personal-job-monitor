import { fileURLToPath } from "node:url";
import { createSafeFetch, detectSource } from "@job-monitor/adapters";
import { parseWebEnv } from "@job-monitor/config";
import { validatePublicHttpsUrl } from "@job-monitor/core";
import { createDatabase } from "@job-monitor/db";
import { resolveHost } from "./resolve-host";
import { createSourceFromUrlWithDependencies } from "./services/create-source";
import { seedStarterSources } from "./seed";
import type { SeedSourceOutcome } from "./seed";

export type SeedCliRuntime = {
  seed(): Promise<SeedSourceOutcome[]>;
  close(): Promise<void>;
};

export type SeedCliDependencies = {
  createRuntime(): SeedCliRuntime;
  log(message: string): void;
  logError(message: string): void;
};

function createProductionRuntime(): SeedCliRuntime {
  const env = parseWebEnv(process.env);
  const db = createDatabase(env.DATABASE_URL);
  const safeFetch = createSafeFetch({ resolve: resolveHost });
  return {
    seed: () =>
      seedStarterSources({
        createSourceFromUrl: (input) =>
          createSourceFromUrlWithDependencies(input, {
            db,
            validateUrl: (url) => validatePublicHttpsUrl(url, resolveHost),
            detect: (url) => detectSource({ url, fetch: safeFetch }),
          }),
      }),
    close: () => db.close(),
  };
}

const productionDependencies: SeedCliDependencies = {
  createRuntime: createProductionRuntime,
  log: (message) => console.log(message),
  logError: (message) => console.error(message),
};

export async function runSeedCli(
  dependencies: SeedCliDependencies = productionDependencies,
): Promise<number> {
  let runtime: SeedCliRuntime | undefined;
  let exitCode = 0;
  try {
    runtime = dependencies.createRuntime();
    const outcomes = await runtime.seed();
    let seeded = 0;
    let failed = 0;
    for (const outcome of outcomes) {
      if (outcome.status === "seeded") {
        seeded += 1;
        dependencies.log(`seeded ${outcome.company} (${outcome.kind}): ${outcome.adapterType}`);
      } else {
        failed += 1;
        dependencies.log(`failed ${outcome.company} (${outcome.kind}): ${outcome.diagnostic}`);
      }
    }
    dependencies.log(`starter seed complete: ${seeded} seeded, ${failed} failed`);
  } catch {
    exitCode = 1;
    dependencies.logError(
      "Starter seed failed before per-source processing completed. Check server configuration and database connectivity.",
    );
  } finally {
    if (runtime) {
      try {
        await runtime.close();
      } catch {
        exitCode = 1;
        dependencies.logError("Starter seed database cleanup failed.");
      }
    }
  }
  return exitCode;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await runSeedCli();
}
