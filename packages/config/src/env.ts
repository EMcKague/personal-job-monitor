import { z } from "zod";

const secret = z.string().min(32);
const httpsUrl = z.url().refine((value) => new URL(value).protocol === "https:");

const webEnvSchema = z.object({
  DATABASE_URL: z.string().min(1),
  AUTH_SECRET: secret,
  AUTH_GOOGLE_ID: z.string().min(1),
  AUTH_GOOGLE_SECRET: z.string().min(1),
  ADMIN_EMAIL: z.email().transform((email) => email.toLowerCase()),
  RESEND_API_KEY: z.string().min(1),
  RESEND_FROM: z.string().min(3),
  NOTIFICATION_EMAIL: z.email(),
  APP_URL: httpsUrl,
  CRON_SECRET: secret,
  SCRAPER_INGEST_SECRET: secret,
});

const scraperEnvSchema = webEnvSchema.pick({
  APP_URL: true,
  SCRAPER_INGEST_SECRET: true,
});

export type WebEnv = z.infer<typeof webEnvSchema>;
export type ScraperEnv = z.infer<typeof scraperEnvSchema>;

export const parseWebEnv = (input: NodeJS.ProcessEnv): WebEnv => webEnvSchema.parse(input);
export const parseScraperEnv = (input: NodeJS.ProcessEnv): ScraperEnv =>
  scraperEnvSchema.parse(input);
