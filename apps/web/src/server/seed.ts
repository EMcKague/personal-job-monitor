import type { SourceWithCompany } from "@job-monitor/db";
import { createSourceFromUrl as createProductionSourceFromUrl } from "./services/create-source";
import type { CreateSourceFromUrlInput } from "./services/create-source";

export const STARTER_SOURCES = [
  { company: "Adobe", kind: "standard", url: "https://careers.adobe.com/us/en" },
  {
    company: "Western Governors University (WGU)",
    kind: "standard",
    url: "https://jobs.wgu.edu/",
  },
  {
    company: "Podium",
    kind: "standard",
    url: "https://job-boards.greenhouse.io/podium81",
  },
  { company: "Domo", kind: "standard", url: "https://www.domo.com/company/careers" },
  {
    company: "Instructure",
    kind: "standard",
    url: "https://www.instructure.com/about/careers",
  },
  { company: "Canopy", kind: "standard", url: "https://www.getcanopy.com/careers/" },
  { company: "Amazon", kind: "goal", url: "https://www.amazon.jobs/en/search" },
  { company: "Apple", kind: "goal", url: "https://jobs.apple.com/en-us/search" },
  { company: "Netflix", kind: "goal", url: "https://jobs.netflix.com/" },
  {
    company: "Google",
    kind: "goal",
    url: "https://www.google.com/about/careers/applications/jobs/results?hl=en_US",
  },
] as const;

export type SeedSourceOutcome =
  | {
      company: string;
      kind: "standard" | "goal";
      status: "seeded";
      adapterType: string;
    }
  | {
      company: string;
      kind: "standard" | "goal";
      status: "failed";
      diagnostic: "source_onboarding_failed";
    };

export type SeedDependencies = {
  createSourceFromUrl(input: CreateSourceFromUrlInput): Promise<SourceWithCompany>;
};

export async function seedStarterSources(
  dependencies: SeedDependencies = { createSourceFromUrl: createProductionSourceFromUrl },
): Promise<SeedSourceOutcome[]> {
  const outcomes: SeedSourceOutcome[] = [];
  for (const starter of STARTER_SOURCES) {
    try {
      const source = await dependencies.createSourceFromUrl({
        companyName: starter.company,
        companyKind: starter.kind,
        sourceName: `${starter.company} careers`,
        url: starter.url,
      });
      outcomes.push({
        company: starter.company,
        kind: starter.kind,
        status: "seeded",
        adapterType: source.adapterType,
      });
    } catch {
      outcomes.push({
        company: starter.company,
        kind: starter.kind,
        status: "failed",
        diagnostic: "source_onboarding_failed",
      });
    }
  }
  return outcomes;
}
