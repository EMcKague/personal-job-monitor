export type EmailMessage = {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  idempotencyKey: string;
};

export interface EmailSender {
  send(message: EmailMessage): Promise<{ messageId: string }>;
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
