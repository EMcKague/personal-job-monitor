import { createSafeFetch, detectSource, type DetectionResult } from "@job-monitor/adapters";
import { parseWebEnv } from "@job-monitor/config";
import { validatePublicHttpsUrl, type ValidatedUrl } from "@job-monitor/core";
import {
  createCompany as createCompanyRecord,
  createDatabase,
  createSource as createSourceRecord,
  findSourceWithCompanyById,
  findSourceWithCompanyByUrl,
  lockSourceUrlIdentity,
  type Database,
  type SourceWithCompany,
} from "@job-monitor/db";
import { resolveHost } from "../resolve-host";

export type CreateSourceFromUrlInput = {
  companyName: string;
  companyKind: "standard" | "goal";
  sourceName: string;
  url: string;
};

export type SourceOnboardingDependencies = {
  db: Database;
  validateUrl(input: string): Promise<ValidatedUrl>;
  detect(input: string): Promise<DetectionResult>;
  createCompany?: typeof createCompanyRecord;
  createSource?: typeof createSourceRecord;
};

export class SourceOnboardingValidationError extends Error {
  readonly code = "invalid_source_input";

  constructor() {
    super("Company name, source name, kind, and URL are required");
    this.name = "SourceOnboardingValidationError";
  }
}

function validatedInput(input: CreateSourceFromUrlInput): CreateSourceFromUrlInput {
  const companyName = input.companyName.trim();
  const sourceName = input.sourceName.trim();
  const url = input.url.trim();
  if (
    companyName === "" ||
    sourceName === "" ||
    url === "" ||
    (input.companyKind !== "standard" && input.companyKind !== "goal")
  ) {
    throw new SourceOnboardingValidationError();
  }
  return { ...input, companyName, sourceName, url };
}

export async function createSourceFromUrlWithDependencies(
  rawInput: CreateSourceFromUrlInput,
  dependencies: SourceOnboardingDependencies,
): Promise<SourceWithCompany> {
  const input = validatedInput(rawInput);
  const validatedUrl = await dependencies.validateUrl(input.url);
  const url = validatedUrl.url.toString();
  const detection = await dependencies.detect(url);
  const createCompany = dependencies.createCompany ?? createCompanyRecord;
  const createSource = dependencies.createSource ?? createSourceRecord;

  return dependencies.db.transaction(async (transaction) => {
    const db = transaction as unknown as Database;
    await lockSourceUrlIdentity(db, url);
    const existing = await findSourceWithCompanyByUrl(db, url);
    if (existing) return existing;

    const company = await createCompany(db, {
      name: input.companyName,
      kind: input.companyKind,
    });
    const unsupported = detection.adapterType === "unsupported";
    const source = await createSource(db, {
      companyId: company.id,
      name: input.sourceName,
      url,
      detectedAdapterType: detection.adapterType,
      detectedRuntime: detection.runtime,
      adapterType: detection.adapterType,
      runtime: detection.runtime,
      adapterConfig: detection.adapterConfig,
      classificationDiagnostics: detection.diagnostics,
      adapterOverrideType: null,
      runtimeOverride: null,
      status: unsupported ? "unsupported" : "healthy",
      active: !unsupported,
    });
    if (source.companyId === company.id) return { ...source, company };

    const canonical = await findSourceWithCompanyById(db, source.id);
    if (!canonical) throw new Error("Persisted source could not be reloaded");
    return canonical;
  });
}

export async function createSourceFromUrl(
  input: CreateSourceFromUrlInput,
): Promise<SourceWithCompany> {
  const env = parseWebEnv(process.env);
  const db = createDatabase(env.DATABASE_URL);
  const safeFetch = createSafeFetch({ resolve: resolveHost });
  try {
    return await createSourceFromUrlWithDependencies(input, {
      db,
      validateUrl: (url) => validatePublicHttpsUrl(url, resolveHost),
      detect: (url) => detectSource({ url, fetch: safeFetch }),
    });
  } finally {
    await db.close();
  }
}
