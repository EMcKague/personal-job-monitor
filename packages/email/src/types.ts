export type EmailMessage = {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  idempotencyKey: string;
};

const emailMessageFields = ["from", "to", "subject", "html", "text", "idempotencyKey"] as const;

export function parseEmailMessage(value: unknown): EmailMessage {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid email message snapshot");
  }
  const record = value as Record<string, unknown>;
  for (const field of emailMessageFields) {
    if (typeof record[field] !== "string" || record[field].length === 0) {
      throw new Error(`invalid email message snapshot: ${field}`);
    }
  }
  return {
    from: record.from as string,
    to: record.to as string,
    subject: record.subject as string,
    html: record.html as string,
    text: record.text as string,
    idempotencyKey: record.idempotencyKey as string,
  };
}

export interface EmailSender {
  send(message: EmailMessage, context?: { signal?: AbortSignal }): Promise<{ messageId: string }>;
}

export type EmailJob = {
  id: string;
  company: string;
  title: string;
  seniority: string | null;
  locations: string[];
  minimumRequirements: string[];
  preferredQualifications: string[];
  compensation: string | null;
  applicationUrl: string;
  dashboardUrl: string;
};

export type SourceHealthTotals = {
  healthy: number;
  warning: number;
  failing: number;
  unsupported: number;
  policy_blocked: number;
  cost_blocked: number;
  paused: number;
};

export type DigestWindowPayload = {
  from: string;
  to: string;
  denverLocalDate: string;
};

export type UnhealthySource = {
  company: string;
  source: string;
  status: Exclude<keyof SourceHealthTotals, "healthy">;
  diagnostics: string[];
  dashboardUrl: string;
};

export type ImmediateMatchesEmailProps = {
  generatedAt: string;
  jobs: EmailJob[];
};

export type DailyDigestEmailProps = {
  generatedAt: string;
  window: DigestWindowPayload;
  applyNowJobs: EmailJob[];
  goalJobs: EmailJob[];
  inactivatedJobs: EmailJob[];
  sourceHealth: SourceHealthTotals;
  unhealthySources: UnhealthySource[];
  dashboardUrl: string;
};
