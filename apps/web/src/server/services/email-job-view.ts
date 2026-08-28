import type { EmailJob } from "@job-monitor/email";
import type { Database } from "@job-monitor/db";

function textArray(value: unknown[]): string[] {
  return value.filter((item): item is string => typeof item === "string");
}

function locationLabels(value: unknown[]): string[] {
  return value.flatMap((item) => {
    if (typeof item === "string") return [item];
    if (
      item !== null &&
      typeof item === "object" &&
      "label" in item &&
      typeof item.label === "string"
    ) {
      return [item.label];
    }
    return [];
  });
}

function compensation(input: {
  compensationText: string | null;
  compensationMin: number | null;
  compensationMax: number | null;
  compensationCurrency: string | null;
  compensationInterval: string | null;
}): string | null {
  if (input.compensationText?.trim()) return input.compensationText.trim();
  if (input.compensationMin === null && input.compensationMax === null) return null;
  const amount =
    input.compensationMin !== null && input.compensationMax !== null
      ? `${input.compensationMin.toLocaleString("en-US")}–${input.compensationMax.toLocaleString("en-US")}`
      : (input.compensationMin ?? input.compensationMax)?.toLocaleString("en-US");
  return [
    input.compensationCurrency,
    amount,
    input.compensationInterval && `/${input.compensationInterval}`,
  ]
    .filter(Boolean)
    .join(" ")
    .replace(" /", "/");
}

export async function loadEmailJobs(
  db: Database,
  jobIds: readonly string[],
  appUrl: string,
): Promise<EmailJob[]> {
  const uniqueIds = [...new Set(jobIds)];
  if (uniqueIds.length === 0) return [];
  const jobRows = await db.query.jobs.findMany({
    where: (table, { inArray }) => inArray(table.id, uniqueIds),
  });
  const companyIds = [...new Set(jobRows.map(({ companyId }) => companyId))];
  const companyRows = await db.query.companies.findMany({
    where: (table, { inArray }) => inArray(table.id, companyIds),
  });
  const companyById = new Map(companyRows.map((company) => [company.id, company.name]));
  const jobById = new Map(jobRows.map((job) => [job.id, job]));
  return uniqueIds.map((id) => {
    const job = jobById.get(id);
    if (!job) throw new Error(`email job not found: ${id}`);
    const company = companyById.get(job.companyId);
    if (!company) throw new Error(`email company not found: ${job.companyId}`);
    return {
      id: job.id,
      company,
      title: job.title,
      seniority: job.seniority,
      locations: locationLabels(job.locations),
      minimumRequirements: textArray(job.minimumRequirements),
      preferredQualifications: textArray(job.preferredQualifications),
      compensation: compensation(job),
      applicationUrl: job.canonicalUrl,
      dashboardUrl: `${appUrl}/jobs/${job.id}`,
    };
  });
}
