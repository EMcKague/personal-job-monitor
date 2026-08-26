# Personal Job Monitor V1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a zero-cost, self-hosted personal job monitor that scans configured company career sites twice daily, preserves job history, and sends immediate and daily Resend notifications through a private Next.js dashboard.

**Architecture:** A pnpm TypeScript monorepo contains a Vercel-hosted Next.js app and a GitHub Actions-hosted Playwright worker. Both produce the same validated scrape contract; the web app alone owns Neon persistence, matching, source health, Auth.js, and Resend delivery.

**Tech Stack:** Node.js 22+, pnpm 9, TypeScript 5.9, Next.js 16.3, React 19.2, Auth.js/NextAuth 5 beta, Neon Postgres, Drizzle ORM, Zod 4, Vitest 4, Playwright 1.62, Resend 6, React Email, Cheerio, and sanitize-html.

**Spec:** `docs/superpowers/specs/2026-08-26-personal-job-monitor-design.md`

## Global Constraints

- One deployment serves one allowlisted Google account; do not add multi-user abstractions.
- Normal personal operation must stay inside Vercel Hobby, Neon Free, Resend Free, and 2,000 GitHub Actions minutes per month.
- Location, programming language, framework, and résumé fit never filter V1 matches.
- Standard-company title matches receive immediate scan-batch email; goal-company title matches appear only in the digest.
- Only `apps/web` may receive `DATABASE_URL` or `RESEND_API_KEY`.
- Store normalized job content and changed versions indefinitely; never store raw page HTML.
- Failed, partial, suspicious zero-result, or incomplete scans never deactivate jobs.
- Normal tests use local fixtures and an isolated Postgres service, never live company sites.
- All URL fetches validate HTTPS destinations and redirects against private and metadata networks.
- Do not log in to sources, solve CAPTCHAs, evade blocking, or bypass an explicit automation restriction.
- Use strict TypeScript, schema validation at every network boundary, TDD for every behavior, and a focused commit after every task.

---

## File and Package Map

```text
apps/web/
  app/                         Next.js routes, pages, and layouts
  components/                  focused dashboard and email-safe UI components
  src/auth.ts                  Auth.js Google configuration and admin guard
  src/server/                  services, route guards, and repositories composition

apps/scraper/
  src/api-client.ts            protected communication with apps/web
  src/browser-adapter.ts       Playwright extraction and request safety
  src/run.ts                   bounded worker orchestration
  src/cli.ts                   scheduled/manual entry point

packages/config/src/           Zod environment schemas
packages/core/src/             domain contracts, normalization, matching, schedules, URL policy
packages/adapters/src/         API/static adapters, detection, and safe HTTP client
packages/db/src/               Drizzle schema, database client, and focused repositories
packages/email/src/            React Email templates and Resend sender port

docs/                          self-hosting, operations, and architecture documentation
```

Dependencies point inward: apps may import packages; `core` imports no workspace package; `adapters`, `db`, and `email` may import `core`; packages never import apps.

---

### Task 1: Monorepo Foundation and Typed Configuration

**Files:**
- Create: `package.json`
- Create: `pnpm-workspace.yaml`
- Create: `tsconfig.base.json`
- Create: `eslint.config.mjs`
- Create: `prettier.config.mjs`
- Create: `vitest.config.ts`
- Create: `.gitignore`
- Create: `.env.example`
- Create: `packages/config/package.json`
- Create: `packages/config/tsconfig.json`
- Create: `packages/config/src/env.test.ts`
- Create: `packages/config/src/env.ts`
- Create: `packages/config/src/index.ts`

**Interfaces:**
- Produces: `parseWebEnv(input: NodeJS.ProcessEnv): WebEnv`
- Produces: `parseScraperEnv(input: NodeJS.ProcessEnv): ScraperEnv`
- Produces: root scripts `build`, `test`, `typecheck`, `lint`, `format:check`

- [ ] **Step 1: Create the workspace manifests and the failing environment test**

Use exact workspace metadata and scripts:

```json
{
  "name": "personal-job-monitor",
  "private": true,
  "packageManager": "pnpm@9.12.0",
  "engines": { "node": ">=22 <25" },
  "scripts": {
    "build": "pnpm -r build",
    "test": "vitest run",
    "typecheck": "pnpm -r typecheck",
    "lint": "eslint .",
    "format:check": "prettier --check ."
  }
}
```

```yaml
# pnpm-workspace.yaml
packages:
  - apps/*
  - packages/*
```

Create `packages/config/package.json` before running filtered installs:

```json
{
  "name": "@job-monitor/config",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/index.ts" },
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "typecheck": "tsc -p tsconfig.json --noEmit"
  }
}
```

Install root tooling and the config package dependency:

```bash
pnpm add -Dw typescript@5.9.3 vitest@4.1.11 eslint@9 prettier@3 @types/node@22 typescript-eslint@8 eslint-config-prettier@10 tsx@4.23.12
pnpm --filter @job-monitor/config add zod@4.4.3
```

Write `packages/config/src/env.test.ts` first:

```ts
import { describe, expect, it } from "vitest";
import { parseScraperEnv, parseWebEnv } from "./env";

const webEnv = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/jobs",
  AUTH_SECRET: "a".repeat(32),
  AUTH_GOOGLE_ID: "google-id",
  AUTH_GOOGLE_SECRET: "google-secret",
  ADMIN_EMAIL: "owner@example.com",
  RESEND_API_KEY: "re_test",
  RESEND_FROM: "Job Watch <onboarding@resend.dev>",
  NOTIFICATION_EMAIL: "owner@example.com",
  APP_URL: "https://jobs.example.com",
  CRON_SECRET: "c".repeat(32),
  SCRAPER_INGEST_SECRET: "s".repeat(32),
};

describe("environment parsing", () => {
  it("parses a complete web environment", () => {
    expect(parseWebEnv(webEnv).ADMIN_EMAIL).toBe("owner@example.com");
  });

  it("rejects a short cron secret", () => {
    expect(() => parseWebEnv({ ...webEnv, CRON_SECRET: "short" })).toThrow();
  });

  it("limits scraper configuration to two secrets", () => {
    expect(
      parseScraperEnv({
        APP_URL: "https://jobs.example.com",
        SCRAPER_INGEST_SECRET: "s".repeat(32),
      }),
    ).toEqual({
      APP_URL: "https://jobs.example.com",
      SCRAPER_INGEST_SECRET: "s".repeat(32),
    });
  });
});
```

- [ ] **Step 2: Run the config test and verify the missing implementation failure**

Run:

```bash
pnpm vitest run packages/config/src/env.test.ts
```

Expected: FAIL because `packages/config/src/env.ts` does not exist.

- [ ] **Step 3: Implement the exact environment schemas**

```ts
// packages/config/src/env.ts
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
```

Export these functions from `packages/config/src/index.ts`. Add strict composite TypeScript configuration in `tsconfig.base.json` and the package `tsconfig.json`. Put every required variable, with non-secret examples, in `.env.example`.

Use this root compiler and test configuration:

```ts
// tsconfig.base.json compilerOptions
{
  "target": "ES2023",
  "lib": ["ES2023", "DOM", "DOM.Iterable"],
  "module": "ESNext",
  "moduleResolution": "Bundler",
  "strict": true,
  "noUncheckedIndexedAccess": true,
  "exactOptionalPropertyTypes": true,
  "esModuleInterop": true,
  "skipLibCheck": true
}
```

```ts
// vitest.config.ts
import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    environment: "node",
    exclude: ["**/node_modules/**", "apps/web/e2e/**"],
  },
});
```

The flat ESLint config applies `typescript-eslint` recommended rules and ignores `.next`, `dist`, `coverage`, and generated Drizzle metadata. `.gitignore` ignores those directories plus `.env*` except `.env.example`, `work/`, and `outputs/`.

- [ ] **Step 4: Verify the foundation**

Run:

```bash
pnpm test
pnpm typecheck
pnpm lint
pnpm format:check
```

Expected: all commands exit 0 and the environment suite reports 3 passing tests.

- [ ] **Step 5: Commit**

```bash
git add package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json eslint.config.mjs prettier.config.mjs vitest.config.ts .gitignore .env.example packages/config
git commit -m "build: scaffold typed monorepo"
```

---

### Task 2: Domain Contracts and Title Matching

**Files:**
- Create: `packages/core/package.json`
- Create: `packages/core/tsconfig.json`
- Create: `packages/core/src/contracts.ts`
- Create: `packages/core/src/contracts.test.ts`
- Create: `packages/core/src/title-classifier.test.ts`
- Create: `packages/core/src/title-classifier.ts`
- Create: `packages/core/src/index.ts`

**Interfaces:**
- Produces: `ScrapedJobSchema`, `ScrapeResultSchema`, `DiagnosticSchema`, browser API schemas
- Produces: `SourceConfigSchema` and `SourceAssignmentSchema`
- Produces: `classifyTitle(title: string): TitleClassification`
- Produces: `classifyMatch(title: string, companyKind: CompanyKind): MatchClassification`
- Consumed later by: every adapter, ingestion, dashboard, browser worker, and email template

Create `packages/core/package.json` with name `@job-monitor/core`, private ESM source export `./src/index.ts`, `build` and `typecheck` scripts using its strict `tsconfig.json`, and dependency `zod@4.4.3`.

- [ ] **Step 1: Write failing contract and title-classifier tests**

Install the schema dependency after creating the package manifest:

```bash
pnpm --filter @job-monitor/core add zod@4.4.3
```

```ts
import { describe, expect, it } from "vitest";
import { classifyMatch, classifyTitle } from "./title-classifier";

describe("classifyTitle", () => {
  it.each([
    ["Software Engineer II", "software-engineer", "mid"],
    ["Software Development Engineer II", "software-development-engineer", "mid"],
    ["Senior Web Developer", "web-developer", "senior"],
    ["Principal Front-End Engineer", "frontend-engineer", "principal"],
    ["Full Stack Developer", "fullstack-developer", "unknown"],
  ] as const)("includes %s", (title, family, seniority) => {
    expect(classifyTitle(title)).toMatchObject({ included: true, family, seniority });
  });

  it.each([
    "Engineering Manager",
    "Software Engineer Intern",
    "QA Automation Engineer",
    "Senior Solutions Engineer",
    "Machine Learning Engineer",
  ])("excludes %s", (title) => {
    expect(classifyTitle(title).included).toBe(false);
  });

  it("uses company kind only after the title matches", () => {
    expect(classifyMatch("Software Developer", "standard").category).toBe("apply_now");
    expect(classifyMatch("Software Developer", "goal").category).toBe("goal");
  });
});
```

Add schema tests that reject a non-HTTPS `canonicalUrl`, a blank title, an inverted compensation range, and a scrape result with an invalid ISO timestamp.

- [ ] **Step 2: Run the tests and verify the exports are missing**

Run:

```bash
pnpm vitest run packages/core/src/title-classifier.test.ts packages/core/src/contracts.test.ts
```

Expected: FAIL with missing `contracts` and `title-classifier` modules.

- [ ] **Step 3: Implement the shared schemas**

Define these exact public types in `contracts.ts`:

```ts
import { z } from "zod";

export const CompanyKindSchema = z.enum(["standard", "goal"]);
export type CompanyKind = z.infer<typeof CompanyKindSchema>;

export const DiagnosticSchema = z.object({
  category: z.enum([
    "network_timeout", "rate_limited", "http_error", "markup_changed",
    "zero_result_anomaly", "pagination_incomplete", "browser_blocked",
    "captcha_detected", "policy_disallowed", "time_budget_exceeded",
    "payload_invalid", "ingestion_unauthorized", "qualification_parse_warning",
    "email_delivery_failed", "unexpected_error",
  ]),
  message: z.string().min(1).max(2_000),
  retryable: z.boolean(),
});

export const LocationSchema = z.object({
  label: z.string().min(1),
  city: z.string().nullable(),
  region: z.string().nullable(),
  country: z.string().nullable(),
});

export const CompensationSchema = z.object({
  minimum: z.number().nonnegative().nullable(),
  maximum: z.number().nonnegative().nullable(),
  currency: z.string().regex(/^[A-Z]{3}$/).nullable(),
  interval: z.enum(["hour", "day", "week", "month", "year"]).nullable(),
}).refine(
  ({ minimum, maximum }) => minimum === null || maximum === null || minimum <= maximum,
  { message: "compensation minimum must not exceed maximum" },
);

export const ScrapedJobSchema = z.object({
  sourceJobId: z.string().min(1).nullable(),
  canonicalUrl: z.url().refine((value) => new URL(value).protocol === "https:"),
  title: z.string().trim().min(1).max(500),
  locations: z.array(LocationSchema),
  remoteStatus: z.enum(["remote", "hybrid", "onsite", "unknown"]),
  compensation: CompensationSchema.nullable(),
  compensationText: z.string().nullable(),
  descriptionHtml: z.string(),
  descriptionText: z.string(),
  sourcePostedAt: z.iso.datetime().nullable(),
  sourceUpdatedAt: z.iso.datetime().nullable(),
});

export const SourceConfigSchema = z.object({
  id: z.uuid(),
  name: z.string().min(1),
  url: z.url().refine((value) => new URL(value).protocol === "https:"),
  adapterType: z.string().min(1),
  adapterConfig: z.record(z.string(), z.unknown()),
});

export const ScrapeResultSchema = z.object({
  sourceId: z.uuid(),
  adapterVersion: z.string().min(1),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime(),
  complete: z.boolean(),
  emptyResultConfirmed: z.boolean(),
  jobs: z.array(ScrapedJobSchema),
  diagnostics: z.array(DiagnosticSchema),
});

export const SourceAssignmentSchema = SourceConfigSchema.extend({
  leaseOwner: z.string().min(1),
  budgetMs: z.number().int().positive().max(240_000),
});

export const BrowserAssignmentsSchema = z.object({
  scanRunId: z.uuid(),
  sources: z.array(SourceAssignmentSchema),
});

export const BrowserIngestRequestSchema = z.object({
  scanRunId: z.uuid(),
  sourceId: z.uuid(),
  result: ScrapeResultSchema,
});

export const IngestSummarySchema = z.object({
  discovered: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative(),
  inactivated: z.number().int().nonnegative(),
  reactivated: z.number().int().nonnegative(),
  newApplyNowJobIds: z.array(z.uuid()),
  newGoalJobIds: z.array(z.uuid()),
});

export const BrowserIngestResponseSchema = z.object({
  accepted: z.boolean(),
  summary: IngestSummarySchema,
});

export const WorkerSummarySchema = z.object({
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
});

export const BrowserCompleteRequestSchema = z.object({
  scanRunId: z.uuid(),
  finishedAt: z.iso.datetime(),
  workerSummary: WorkerSummarySchema,
});

export const BrowserCompleteResponseSchema = z.object({
  finalized: z.boolean(),
  notificationQueued: z.boolean(),
});

export type ScrapedJob = z.infer<typeof ScrapedJobSchema>;
export type Compensation = z.infer<typeof CompensationSchema>;
export type ScrapeResult = z.infer<typeof ScrapeResultSchema>;
export type Diagnostic = z.infer<typeof DiagnosticSchema>;
export type SourceConfig = z.infer<typeof SourceConfigSchema>;
export type SourceAssignment = z.infer<typeof SourceAssignmentSchema>;
export type BrowserAssignments = z.infer<typeof BrowserAssignmentsSchema>;
export type BrowserIngestRequest = z.infer<typeof BrowserIngestRequestSchema>;
export type BrowserIngestResponse = z.infer<typeof BrowserIngestResponseSchema>;
export type BrowserCompleteRequest = z.infer<typeof BrowserCompleteRequestSchema>;
export type BrowserCompleteResponse = z.infer<typeof BrowserCompleteResponseSchema>;
export type IngestSummary = z.infer<typeof IngestSummarySchema>;
export type WorkerSummary = z.infer<typeof WorkerSummarySchema>;
```

- [ ] **Step 4: Implement deterministic title and match classification**

Use normalized lowercase punctuation and ordered include/exclude rules. Return reasons for every decision:

```ts
export type TitleClassification = {
  included: boolean;
  family: string | null;
  seniority: "junior" | "mid" | "senior" | "staff" | "principal" | "lead" | "unknown";
  reasons: string[];
};

export type MatchClassification = TitleClassification & {
  category: "apply_now" | "goal" | "excluded";
};

const EXCLUSIONS = [
  ["manager", /\b(manager|director|vice president|vp)\b/i],
  ["internship", /\b(intern|internship)\b/i],
  ["qa-test", /\b(qa|quality assurance|test engineer|sdet)\b/i],
  ["data-ml", /\b(data engineer|machine learning engineer|ml engineer)\b/i],
  ["security", /\bsecurity engineer\b/i],
  ["solutions-sales-support", /\b(solutions|sales|support) engineer\b/i],
] as const;

const FAMILIES = [
  ["software-development-engineer", /\bsoftware development engineer\b/i],
  ["software-engineer", /\bsoftware engineer\b/i],
  ["software-developer", /\bsoftware developer\b/i],
  ["web-engineer", /\bweb (?:development )?engineer\b/i],
  ["web-developer", /\bweb developer\b/i],
  ["frontend-engineer", /\b(front[ -]?end) engineer\b/i],
  ["frontend-developer", /\b(front[ -]?end) developer\b/i],
  ["backend-engineer", /\b(back[ -]?end) engineer\b/i],
  ["backend-developer", /\b(back[ -]?end) developer\b/i],
  ["fullstack-engineer", /\b(full[ -]?stack) engineer\b/i],
  ["fullstack-developer", /\b(full[ -]?stack) developer\b/i],
  ["application-engineer", /\bapplication engineer\b/i],
  ["application-developer", /\bapplication developer\b/i],
] as const;
```

Seniority order is `principal`, `staff`, `lead`, `senior|sr`, `junior|jr`, then `mid|ii|iii`; default is `unknown`. `classifyMatch` returns `excluded` unless the title is included, otherwise `goal` for goal companies and `apply_now` for standard companies. The UI renders `apply_now` as “Apply now.”

- [ ] **Step 5: Verify and commit**

Run:

```bash
pnpm vitest run packages/core
pnpm typecheck
pnpm lint
```

Expected: contract and classifier tests pass.

```bash
git add packages/core pnpm-lock.yaml
git commit -m "feat: define scrape contracts and title matching"
```

---

### Task 3: Content Normalization and Qualification Extraction

**Files:**
- Create: `packages/core/src/qualifications.test.ts`
- Create: `packages/core/src/qualifications.ts`
- Create: `packages/core/src/normalize-job.test.ts`
- Create: `packages/core/src/normalize-job.ts`
- Modify: `packages/core/src/contracts.ts`
- Modify: `packages/core/src/index.ts`

**Interfaces:**
- Consumes: `ScrapedJob`
- Produces: `extractQualifications(html: string): QualificationSections`
- Produces: `normalizeScrapedJob(job: ScrapedJob): NormalizedJob`
- Produces: stable `contentHash` used by job versioning

- [ ] **Step 1: Write failing extraction tests**

```ts
import { describe, expect, it } from "vitest";
import { extractQualifications } from "./qualifications";

describe("extractQualifications", () => {
  it("separates explicit minimum and preferred sections", () => {
    const result = extractQualifications(`
      <h2>Minimum Qualifications</h2><ul><li>3 years TypeScript</li></ul>
      <h2>Preferred Qualifications</h2><ul><li>Postgres experience</li></ul>
    `);
    expect(result).toEqual({
      minimum: ["3 years TypeScript"],
      preferred: ["Postgres experience"],
      confidence: "high",
    });
  });

  it("does not invent sections from unheaded prose", () => {
    expect(extractQualifications("<p>Come build useful software.</p>")).toEqual({
      minimum: [], preferred: [], confidence: "low",
    });
  });
});
```

Add normalization assertions that unsafe tags and event attributes disappear, whitespace is stable, canonical URLs lose tracking parameters, structured compensation remains normalized, and identical normalized content produces the same SHA-256 hash.

- [ ] **Step 2: Run tests and verify failure**

Run:

```bash
pnpm vitest run packages/core/src/qualifications.test.ts packages/core/src/normalize-job.test.ts
```

Expected: FAIL because both modules are missing.

- [ ] **Step 3: Implement structural qualification extraction**

Install focused parsing dependencies:

```bash
pnpm --filter @job-monitor/core add cheerio@1.2.0 sanitize-html@2.17.7
pnpm --filter @job-monitor/core add -D @types/sanitize-html
```

Implement heading-driven sibling collection. Use these heading groups exactly:

```ts
const MINIMUM_HEADING = /^(minimum|required|basic|what you(?:'|’)ll need|requirements)/i;
const PREFERRED_HEADING = /^(preferred|nice to have|bonus|ideally|what sets you apart)/i;

export type QualificationSections = {
  minimum: string[];
  preferred: string[];
  confidence: "high" | "medium" | "low";
};
```

Walk `h1` through `h6` in document order, collect list items or paragraph text until the next heading of equal or higher rank, preserve bullet order, and deduplicate exact normalized strings. Confidence is `high` when both heading groups exist, `medium` when exactly one exists, and `low` when neither exists.

- [ ] **Step 4: Implement normalized job output**

Add these exact output fields:

```ts
export type NormalizedJob = ScrapedJob & {
  canonicalUrl: string;
  descriptionHtml: string;
  descriptionText: string;
  minimumRequirements: string[];
  preferredQualifications: string[];
  qualificationConfidence: "high" | "medium" | "low";
  contentHash: string;
};
```

Allow only semantic text tags (`p`, headings, lists, `strong`, `em`, `a`, `br`) and only HTTPS `href` attributes. Remove common tracking parameters (`utm_*`, `gh_src`, `lever-source`) from canonical URLs while preserving job identifiers. Normalize currency to a three-letter uppercase code and reject inverted numeric ranges; do not infer numeric compensation from ambiguous prose. Hash a stable JSON object containing normalized title, URL, locations, structured compensation, compensation source text, description, and qualification arrays.

- [ ] **Step 5: Verify and commit**

```bash
pnpm vitest run packages/core
pnpm typecheck
pnpm lint
git add packages/core pnpm-lock.yaml
git commit -m "feat: normalize jobs and split qualifications"
```

Expected: all core tests pass and the hash test is stable across repeated runs.

---

### Task 4: Safe URL Policy and Denver Schedule Gates

**Files:**
- Create: `packages/core/src/public-url.test.ts`
- Create: `packages/core/src/public-url.ts`
- Create: `packages/core/src/schedule.test.ts`
- Create: `packages/core/src/schedule.ts`
- Modify: `packages/core/src/index.ts`

**Interfaces:**
- Produces: `validatePublicHttpsUrl(input: string, resolve: ResolveHost): Promise<ValidatedUrl>`
- Produces: `isDenverSlot(now: Date, hour: 6 | 17 | 18): boolean`
- Produces: `scheduleKey(task: ScheduleTask, now: Date): string`
- Consumed by: source creation, every redirect, Playwright routing, and cron handlers

```ts
export type ScheduleTask = "morning-scan" | "evening-scan" | "daily-digest";
```

- [ ] **Step 1: Write failing URL and daylight-saving tests**

```ts
import { describe, expect, it } from "vitest";
import { validatePublicHttpsUrl } from "./public-url";
import { isDenverSlot, scheduleKey } from "./schedule";

describe("public URL validation", () => {
  it("accepts a public HTTPS destination", async () => {
    await expect(validatePublicHttpsUrl("https://jobs.example.com", async () => ["8.8.8.8"]))
      .resolves.toMatchObject({ hostname: "jobs.example.com" });
  });

  it.each(["127.0.0.1", "10.0.0.4", "169.254.169.254", "::1", "fc00::1"])(
    "rejects %s", async (address) => {
      await expect(validatePublicHttpsUrl("https://jobs.example.com", async () => [address]))
        .rejects.toThrow("non-public address");
    },
  );
});

describe("Denver scheduling", () => {
  it("recognizes 6 AM in summer and winter", () => {
    expect(isDenverSlot(new Date("2026-07-01T12:30:00Z"), 6)).toBe(true);
    expect(isDenverSlot(new Date("2026-01-01T13:30:00Z"), 6)).toBe(true);
  });

  it("creates one local-date idempotency key", () => {
    expect(scheduleKey("morning-scan", new Date("2026-07-01T12:30:00Z")))
      .toBe("morning-scan:2026-07-01");
  });
});
```

- [ ] **Step 2: Run tests and verify missing modules**

```bash
pnpm vitest run packages/core/src/public-url.test.ts packages/core/src/schedule.test.ts
```

Expected: FAIL with unresolved module errors.

- [ ] **Step 3: Implement public address validation**

Install `ipaddr.js`, parse literal IP hosts without DNS, resolve names through the injected resolver, and reject any address whose range is not `unicast`:

```ts
import ipaddr from "ipaddr.js";
import { isIP } from "node:net";

const BLOCKED_RANGES = new Set([
  "unspecified", "broadcast", "multicast", "linkLocal", "loopback",
  "private", "reserved", "uniqueLocal", "ipv4Mapped", "rfc6145",
  "rfc6052", "6to4", "teredo", "carrierGradeNat",
]);

export type ResolveHost = (hostname: string) => Promise<string[]>;
export type ValidatedUrl = { url: URL; hostname: string; addresses: string[] };

export async function validatePublicHttpsUrl(input: string, resolve: ResolveHost): Promise<ValidatedUrl> {
  const url = new URL(input);
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("HTTPS URL required");
  const addresses = isIP(url.hostname) ? [url.hostname] : await resolve(url.hostname);
  if (addresses.length === 0) throw new Error("hostname did not resolve");
  for (const address of addresses) {
    if (BLOCKED_RANGES.has(ipaddr.parse(address).range())) throw new Error("non-public address");
  }
  return { url, hostname: url.hostname, addresses };
}
```

- [ ] **Step 4: Implement timezone-safe gates**

Use `Intl.DateTimeFormat` with `timeZone: "America/Denver"` to obtain local date and hour. `isDenverSlot` accepts the full target hour because Vercel Hobby is imprecise within that hour. `scheduleKey` supports `morning-scan`, `evening-scan`, and `daily-digest` and uses the Denver-local ISO date.

- [ ] **Step 5: Verify and commit**

```bash
pnpm --filter @job-monitor/core add ipaddr.js
pnpm vitest run packages/core
pnpm typecheck
pnpm lint
git add packages/core pnpm-lock.yaml
git commit -m "feat: secure source URLs and local schedules"
```

---

### Task 5: Postgres Schema, Migrations, and Repository Primitives

**Files:**
- Create: `packages/db/package.json`
- Create: `packages/db/tsconfig.json`
- Create: `packages/db/drizzle.config.ts`
- Create: `packages/db/src/schema.ts`
- Create: `packages/db/src/client.ts`
- Create: `packages/db/src/company-source-repository.ts`
- Create: `packages/db/src/scan-repository.ts`
- Create: `packages/db/src/notification-repository.ts`
- Create: `packages/db/src/index.ts`
- Create: `packages/db/src/repositories.test.ts`
- Create: `packages/db/drizzle/0000_initial.sql` via Drizzle Kit
- Create: `docker-compose.test.yml`
- Create: `scripts/test-database.ts`
- Modify: `package.json`

**Interfaces:**
- Produces: `createDatabase(url: string): Database`
- Produces: company/source CRUD and archive functions
- Produces: `createScanRun`, `leaseSources`, `completeScanRun`, `recordSourceScan`
- Produces: outbox insert/claim/deliver/fail primitives
- Consumed later by: ingestion, scanner, internal routes, email worker, dashboard

Create `packages/db/package.json` with name `@job-monitor/db`, private ESM source export `./src/index.ts`, scripts `build`, `typecheck`, `db:generate`, and `db:migrate`, and no dependency on an app package.

- [ ] **Step 1: Write failing database repository tests**

Start an isolated Postgres 17 service on port `55432` in `docker-compose.test.yml`. Write a test helper that applies checked-in migrations before the suite and truncates application tables between tests.

```ts
import { beforeEach, describe, expect, it } from "vitest";
import { companies, sources } from "./schema";
import { archiveSource, createCompany, createSource, leaseSources } from "./company-source-repository";
import { testDb, truncateAll } from "../../../scripts/test-database";

describe("source repository", () => {
  beforeEach(async () => truncateAll());

  it("archives a source without deleting its company", async () => {
    const company = await createCompany(testDb, { name: "Podium", kind: "standard" });
    const source = await createSource(testDb, {
      companyId: company.id,
      name: "Podium jobs",
      url: "https://job-boards.greenhouse.io/podium81",
      adapterType: "greenhouse",
      runtime: "vercel",
    });
    await archiveSource(testDb, source.id, new Date("2026-08-26T12:00:00Z"));
    expect(await testDb.select().from(sources)).toHaveLength(1);
    expect((await testDb.select().from(companies))[0]?.archivedAt).toBeNull();
  });

  it("leases one active source only once", async () => {
    const company = await createCompany(testDb, { name: "Canopy", kind: "standard" });
    await createSource(testDb, {
      companyId: company.id,
      name: "Canopy jobs",
      url: "https://www.getcanopy.com/careers/",
      adapterType: "static-html",
      runtime: "vercel",
    });
    const first = await leaseSources(testDb, {
      runtime: "vercel", scanRunId: crypto.randomUUID(), limit: 10,
      now: new Date("2026-08-26T12:00:00Z"), leaseMs: 300_000,
    });
    const second = await leaseSources(testDb, {
      runtime: "vercel", scanRunId: crypto.randomUUID(), limit: 10,
      now: new Date("2026-08-26T12:00:01Z"), leaseMs: 300_000,
    });
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(0);
  });
});
```

- [ ] **Step 2: Run the database suite and verify failure**

```bash
docker compose -f docker-compose.test.yml up -d --wait
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:55432/job_monitor pnpm vitest run packages/db/src/repositories.test.ts
```

Expected: FAIL because the schema and repository modules do not exist.

- [ ] **Step 3: Define the complete schema**

Install Drizzle and Postgres.js:

```bash
pnpm --filter @job-monitor/db add drizzle-orm@0.45.2 postgres@3.4.7 @job-monitor/core@workspace:*
pnpm --filter @job-monitor/db add -D drizzle-kit@0.31.10
```

Create Postgres enums for:

```ts
company_kind:        standard | goal
source_runtime:      vercel | github_actions
source_status:       healthy | warning | failing | unsupported | policy_blocked | cost_blocked | paused
remote_status:       remote | hybrid | onsite | unknown
qualification_conf:  high | medium | low
scan_trigger:        schedule | manual | stale_finalizer | live_smoke
scan_status:         running | complete | partial | failed
job_event_type:      discovered | updated | inactivated | reactivated
match_category:      apply_now | goal | excluded
notification_type:   immediate | digest
delivery_status:     pending | sending | delivered | failed
```

Create these exact tables and relationships:

```text
companies: id, name, kind, notes, created_at, updated_at, archived_at
sources: id, company_id, name, url, detected_adapter_type, detected_runtime,
         adapter_type, adapter_config(jsonb), adapter_version, runtime,
         classification_diagnostics(jsonb), adapter_override_type, runtime_override,
         status, active, last_attempted_at, last_succeeded_at, last_match_at,
         last_job_count, consecutive_failures, consecutive_budget_failures,
         lease_owner, lease_expires_at, created_at, updated_at, archived_at
scan_runs: id, idempotency_key(unique), runtime, trigger, slot, local_date, status,
           started_at, finished_at, expected_sources, completed_sources, summary(jsonb)
source_scans: id, scan_run_id, source_id, adapter_type, started_at, finished_at,
              duration_ms, observed_count, complete, status, diagnostics(jsonb)
jobs: id, source_id, company_id, source_job_id, canonical_url, title, title_family,
      seniority, match_category, match_reasons(jsonb), locations(jsonb), remote_status,
      compensation_min, compensation_max, compensation_currency, compensation_interval,
      compensation_text, description_html, description_text, minimum_requirements(jsonb),
      preferred_qualifications(jsonb), qualification_confidence, content_hash,
      source_posted_at, source_updated_at, first_seen_at, last_seen_at, inactive_at,
      active, created_at, updated_at
job_versions: id, job_id, source_scan_id, content_hash, locations(jsonb), compensation_min,
              compensation_max, compensation_currency, compensation_interval, compensation_text,
              description_html, description_text, minimum_requirements(jsonb),
              preferred_qualifications(jsonb), qualification_confidence,
              source_posted_at, source_updated_at, observed_at
job_events: id, scan_run_id, source_scan_id, job_id, event_type, match_category, created_at
notification_outbox: id, type, idempotency_key(unique), payload(jsonb), status,
                     attempts, next_attempt_at, locked_until, last_error, created_at, updated_at
notifications: id, outbox_id, scan_run_id, job_ids(jsonb), type, recipient, status, resend_message_id,
               error_message, sent_at, created_at
```

Add partial unique indexes for `(source_id, source_job_id)` where `source_job_id IS NOT NULL`, `(source_id, canonical_url)`, `(job_id, content_hash)` in `job_versions`, `(scan_run_id, job_id, event_type)` in `job_events`, `(scan_run_id, source_id)` in `source_scans`, and `outbox_id` in `notifications`. Foreign keys retain history: archive source/company rows rather than cascading job deletion. Check constraints reject negative compensation and ranges where both values exist and `compensation_min > compensation_max`.

Use Postgres.js with `max: 1` and `prepare: false` in `createDatabase`; expose a `close()` function for tests and CLI processes.

- [ ] **Step 4: Implement focused repository functions**

Use these exact signatures:

```ts
createCompany(db, input: { name: string; kind: CompanyKind; notes?: string | null }): Promise<Company>
createSource(db, input: CreateSourceInput): Promise<Source>
updateSource(db, id: string, patch: UpdateSourceInput): Promise<Source>
archiveSource(db, id: string, at: Date): Promise<void>
listSources(db, filters?: SourceFilters): Promise<SourceWithCompany[]>
createScanRun(db, input: CreateScanRunInput): Promise<{ created: boolean; run: ScanRun }>
leaseSources(db, input: LeaseSourcesInput): Promise<SourceWithCompany[]>
releaseSourceLease(db, sourceId: string, owner: string): Promise<void>
recordSourceScan(db, input: RecordSourceScanInput): Promise<SourceScan>
completeScanRun(db, input: CompleteScanRunInput): Promise<ScanRun>
enqueueOutbox(db, input: EnqueueOutboxInput): Promise<{ created: boolean; id: string }>
claimOutbox(db, now: Date, limit: number): Promise<OutboxRecord[]>
markOutboxDelivered(db, input: DeliveredOutboxInput): Promise<void>
markOutboxFailed(db, input: FailedOutboxInput): Promise<void>
```

All update/archive functions must return or throw on an unknown ID; no silent no-op mutations.

When `CreateSourceInput` has no separate detection values, the repository initializes detected and effective adapter/runtime fields to the supplied effective values. Source onboarding supplies both sets explicitly, and reclassification changes only the effective/override fields.

`leaseSources` selects only active, nonarchived sources in `healthy`, `warning`, or `failing` status whose lease is absent or expired. It excludes `paused`, `unsupported`, `policy_blocked`, and `cost_blocked` until an explicit owner mutation changes their status and resets the relevant counters.

- [ ] **Step 5: Generate and verify the migration**

```bash
pnpm --filter @job-monitor/db drizzle-kit generate --name initial
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:55432/job_monitor pnpm vitest run packages/db
pnpm typecheck
pnpm lint
```

Expected: the migration applies to an empty database, both repository tests pass, and a second migration application is a no-op.

- [ ] **Step 6: Commit**

```bash
git add package.json pnpm-lock.yaml docker-compose.test.yml scripts/test-database.ts packages/db
git commit -m "feat: add durable job monitor schema"
```

---

### Task 6: Transactional Job Ingestion and History

**Files:**
- Create: `packages/db/src/ingest-result.test.ts`
- Create: `packages/db/src/ingest-result.ts`
- Create: `packages/db/src/job-repository.ts`
- Modify: `packages/db/src/schema.ts`
- Modify: `packages/db/src/index.ts`

**Interfaces:**
- Consumes: `ScrapeResult`, `NormalizedJob`, title matcher, scan/source records
- Produces: `ingestScrapeResult(db, input: IngestScrapeResultInput): Promise<IngestSummary>`
- Produces: persisted jobs, versions, and lifecycle events
- Consumed later by: lightweight scanner and protected browser ingestion endpoint

- [ ] **Step 1: Write failing lifecycle integration tests**

Create one full `IngestScrapeResultInput` fixture named `firstInput`; its nested result has `emptyResultConfirmed: false` and one matching software job. Test these four cases in order:

```ts
it("creates one job, version, and discovered event", async () => {
  const summary = await ingestScrapeResult(testDb, firstInput);
  expect(summary).toMatchObject({ discovered: 1, updated: 0, inactivated: 0 });
  expect(await countRows(testDb, jobs)).toBe(1);
  expect(await countRows(testDb, jobVersions)).toBe(1);
  expect(await countRows(testDb, jobEvents)).toBe(1);
});

it("is idempotent for an identical repeated observation", async () => {
  await ingestScrapeResult(testDb, firstInput);
  const repeated = await ingestScrapeResult(testDb, { ...firstInput, sourceScanId: secondScanId });
  expect(repeated).toMatchObject({ discovered: 0, updated: 0, inactivated: 0 });
  expect(await countRows(testDb, jobVersions)).toBe(1);
});

it("adds a version when normalized content changes", async () => {
  await ingestScrapeResult(testDb, firstInput);
  const changed = withDescription(firstInput, "<p>Changed description</p>");
  expect(await ingestScrapeResult(testDb, changed)).toMatchObject({ updated: 1 });
  expect(await countRows(testDb, jobVersions)).toBe(2);
});

it("inactivates missing jobs only after a trusted complete result", async () => {
  await ingestScrapeResult(testDb, firstInput);
  await ingestScrapeResult(testDb, {
    ...emptyInput,
    result: { ...emptyInput.result, complete: false },
  });
  expect((await getOnlyJob(testDb)).active).toBe(true);
  await ingestScrapeResult(testDb, {
    ...emptyInput,
    result: { ...emptyInput.result, complete: true, emptyResultConfirmed: true },
  });
  expect((await getOnlyJob(testDb)).active).toBe(false);
});
```

Also test URL fallback deduplication, reactivation, goal-company classification, and a suspicious unconfirmed zero result.

- [ ] **Step 2: Run the suite and verify failure**

```bash
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:55432/job_monitor pnpm vitest run packages/db/src/ingest-result.test.ts
```

Expected: FAIL because `ingest-result.ts` and its job-repository operations are missing.

- [ ] **Step 3: Implement focused job-repository operations**

Implement and export these transaction-scoped operations:

```ts
findJobByIdentity(tx, input: { sourceId: string; sourceJobId: string | null; canonicalUrl: string }): Promise<Job | null>
insertJob(tx, input: NewJob): Promise<Job>
updateObservedJob(tx, jobId: string, patch: ObservedJobPatch): Promise<Job>
insertJobVersion(tx, input: NewJobVersion): Promise<{ created: boolean }>
insertJobEvent(tx, input: NewJobEvent): Promise<{ created: boolean }>
listActiveUnobservedJobs(tx, input: { sourceId: string; observedJobIds: string[] }): Promise<Job[]>
markJobInactive(tx, input: { jobId: string; at: Date }): Promise<void>
```

All identity lookups use the partial unique indexes from Task 5. Convert a concurrent unique-key collision into a reload-and-continue path inside the transaction.

- [ ] **Step 4: Implement one-transaction-per-source ingestion**

Use this public input and output:

```ts
import type { IngestSummary, ScrapeResult } from "@job-monitor/core";

export type IngestScrapeResultInput = {
  scanRunId: string;
  sourceScanId: string;
  source: SourceWithCompany;
  result: ScrapeResult;
  observedAt: Date;
};
```

Inside one database transaction:

1. Validate and normalize every scraped job.
2. Classify its title and company kind.
3. Upsert by source job ID, otherwise canonical URL.
4. Insert a version only when `contentHash` is new.
5. Insert `discovered` on first insert, `updated` on content-hash change, `reactivated` when an inactive job returns, and `inactivated` only during trusted missing-job reconciliation.
6. Update `lastSeenAt` and reactivate a previously inactive job.
7. If and only if `result.complete` and (`jobs.length > 0` or `emptyResultConfirmed`), inactivate previously active unobserved jobs and insert events.
8. When at least one newly discovered title matches, update the source's `lastMatchAt` to `observedAt`.

Return only genuinely discovered matching IDs in the immediate/goal arrays; updated or reactivated jobs are not “new job” notifications.

- [ ] **Step 5: Verify rollback and concurrency**

Add tests that inject an invalid second job and confirm no first job is committed, then run two identical ingestion promises concurrently and confirm uniqueness constraints yield one job/version/event rather than an uncaught error.

```bash
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:55432/job_monitor pnpm vitest run packages/db/src/ingest-result.test.ts
pnpm typecheck
pnpm lint
```

Expected: all ingestion tests pass.

- [ ] **Step 6: Commit**

```bash
git add packages/core packages/db pnpm-lock.yaml
git commit -m "feat: ingest versioned job observations"
```

---

### Task 7: Safe HTTP Client and Public ATS Adapters

**Files:**
- Create: `packages/adapters/package.json`
- Create: `packages/adapters/tsconfig.json`
- Create: `packages/adapters/src/types.ts`
- Create: `packages/adapters/src/safe-fetch.test.ts`
- Create: `packages/adapters/src/safe-fetch.ts`
- Create: `packages/adapters/src/greenhouse.test.ts`
- Create: `packages/adapters/src/greenhouse.ts`
- Create: `packages/adapters/src/lever.test.ts`
- Create: `packages/adapters/src/lever.ts`
- Create: `packages/adapters/src/ashby.test.ts`
- Create: `packages/adapters/src/ashby.ts`
- Create: `packages/adapters/src/fixtures/greenhouse.json`
- Create: `packages/adapters/src/fixtures/lever.json`
- Create: `packages/adapters/src/fixtures/ashby.json`
- Create: `packages/adapters/src/index.ts`

**Interfaces:**
- Produces: `SourceAdapter` and injectable `SafeFetch`
- Produces: `createGreenhouseAdapter`, `createLeverAdapter`, `createAshbyAdapter`
- Every adapter returns the Task 2 `ScrapeResult` with `emptyResultConfirmed`

Create `packages/adapters/package.json` with name `@job-monitor/adapters`, private ESM source export `./src/index.ts`, `build` and `typecheck` scripts, and workspace dependency `@job-monitor/core`.

Define the adapter port in `types.ts`:

```ts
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
```

- [ ] **Step 1: Write failing safe-fetch redirect tests**

Use an injected resolver and dispatcher factory so tests never make network calls. Assert that the initial URL is validated, a public redirect is revalidated, a redirect to `https://169.254.169.254/latest/meta-data` is rejected, more than five redirects fails, and a response over 10 MB fails.

```ts
await expect(safeFetch("https://jobs.example.com", depsThatRedirectToMetadata))
  .rejects.toThrow("non-public address");
```

- [ ] **Step 2: Implement a DNS-pinned safe HTTP client**

Install `undici`. For each request hop:

1. Call `validatePublicHttpsUrl`.
2. Choose a validated address.
3. Create an Undici `Agent` whose `connect.lookup` returns that exact address.
4. Use `redirect: "manual"`.
5. Re-run all checks for each `Location` header.
6. Apply a 20-second abort timer and a streaming 10 MB response limit.

Export:

```ts
export type SafeFetch = (url: string, init?: RequestInit) => Promise<Response>;
export type SafeFetchDependencies = {
  resolve: ResolveHost;
  createDispatcher(validated: ValidatedUrl): Dispatcher;
};
export declare function createSafeFetch(deps: SafeFetchDependencies): SafeFetch;
```

- [ ] **Step 3: Write failing fixture contract tests for all three ATS adapters**

For each adapter, inject a `SafeFetch` returning the fixture and assert:

```ts
expect(result).toMatchObject({
  complete: true,
  emptyResultConfirmed: false,
  diagnostics: [],
  jobs: [{ title: expect.any(String), canonicalUrl: expect.stringMatching(/^https:/) }],
});
expect(ScrapeResultSchema.safeParse(result).success).toBe(true);
```

Add an explicit empty fixture for each ATS and assert `emptyResultConfirmed: true` because the official API returned a valid empty job array. Every mapped job sets `compensation` explicitly: structured source data is normalized to the shared schema, while unavailable or ambiguous data is `null` and may remain visible only in `compensationText`.

- [ ] **Step 4: Implement Greenhouse mapping**

Recognize `boards.greenhouse.io/{token}` and `job-boards.greenhouse.io/{token}`. Fetch:

```text
https://boards-api.greenhouse.io/v1/boards/{token}/jobs?content=true
```

Map `id`, `absolute_url`, `title`, `location.name`, `content`, and `updated_at`. Decode HTML entities once, preserve the job description HTML for core sanitization, and use adapter version `greenhouse-v1`.

- [ ] **Step 5: Implement Lever and Ashby mapping**

Lever recognizes `jobs.lever.co/{site}` and fetches:

```text
https://api.lever.co/v0/postings/{site}?mode=json
```

Map `id`, `hostedUrl`, `text`, `categories.location`, `workplaceType`, structured `salaryRange`, `descriptionPlain`, and `lists` into one description.

Ashby recognizes `jobs.ashbyhq.com/{board}` and fetches:

```text
https://api.ashbyhq.com/posting-api/job-board/{board}?includeCompensation=true
```

Map `jobUrl`, `applyUrl`, `title`, primary and secondary locations, `isRemote`, structured and source-text compensation, description HTML/plain text, and publication timestamp. Use `jobUrl` as the canonical URL and a stable ID from the response or URL path.

- [ ] **Step 6: Verify and commit**

```bash
pnpm --filter @job-monitor/adapters add undici @job-monitor/core@workspace:*
pnpm vitest run packages/adapters
pnpm typecheck
pnpm lint
git add packages/adapters pnpm-lock.yaml
git commit -m "feat: add safe public ATS adapters"
```

Expected: safe-fetch security tests and normal/empty contract fixtures all pass.

---

### Task 8: Static HTML Adapter and Source Detection

**Files:**
- Create: `packages/adapters/src/static-html.test.ts`
- Create: `packages/adapters/src/static-html.ts`
- Create: `packages/adapters/src/detect-source.test.ts`
- Create: `packages/adapters/src/detect-source.ts`
- Create: `packages/adapters/src/fixtures/json-ld-board.html`
- Create: `packages/adapters/src/fixtures/selector-board.html`
- Create: `packages/adapters/src/fixtures/javascript-shell.html`
- Modify: `packages/adapters/src/index.ts`

**Interfaces:**
- Produces: `StaticHtmlConfig`
- Produces: `createStaticHtmlAdapter(fetch: SafeFetch): SourceAdapter`
- Produces: `detectSource(input: DetectSourceInput): Promise<DetectionResult>`
- Consumed by: source creation and manual adapter reclassification

- [ ] **Step 1: Write failing static extraction tests**

Test a page containing one `application/ld+json` `JobPosting`, an `@graph` containing multiple postings, selector-configured cards, pagination marked incomplete, and a JS shell with no job data.

```ts
expect(await adapter.scrape(jsonLdSource)).toMatchObject({
  complete: true,
  jobs: [{ title: "Software Engineer II", sourceJobId: "job-123" }],
});
```

- [ ] **Step 2: Implement JSON-LD-first static extraction**

Use Cheerio. Parse JSON-LD arrays and `@graph`, select objects where `@type` includes `JobPosting`, and map `identifier`, `title`, `url`, `jobLocation`, `jobLocationType`, structured `baseSalary`, description, `datePosted`, and `validThrough`. If configured selectors are present, use:

```ts
export type StaticHtmlConfig = {
  itemSelector: string;
  titleSelector: string;
  urlSelector: string;
  locationSelector?: string;
  descriptionSelector?: string;
  nextPageSelector?: string;
};
```

Follow at most 25 validated pages. Set `complete: false` with `pagination_incomplete` if pagination loops, exceeds the cap, or a later page fails.

- [ ] **Step 3: Write failing detection tests**

Assert known ATS URLs are classified without a probe, JSON-LD is `static-html`/`vercel`, a page with a JS root and script bundles but no job content is `playwright`/`github_actions`, and an access-denied/CAPTCHA page is `unsupported` with `browser_blocked` or `captcha_detected` rather than automatically assigned for evasion.

- [ ] **Step 4: Implement deterministic detection**

Return:

```ts
export type DetectionResult = {
  adapterType: "greenhouse" | "lever" | "ashby" | "static-html" | "playwright" | "unsupported";
  runtime: "vercel" | "github_actions";
  confidence: "high" | "medium" | "low";
  adapterConfig: Record<string, unknown>;
  diagnostics: Diagnostic[];
};
```

Detection order is URL pattern, official endpoint probe, JSON-LD/static jobs, JavaScript-rendering evidence, then unsupported. Never classify a CAPTCHA or explicit denial as Playwright work.

- [ ] **Step 5: Verify and commit**

```bash
pnpm vitest run packages/adapters
pnpm typecheck
pnpm lint
git add packages/adapters
git commit -m "feat: detect and parse static job boards"
```

---

### Task 9: Lightweight Scan Orchestration and Source Health

**Files:**
- Create: `apps/web/package.json`
- Create: `apps/web/tsconfig.json`
- Create: `apps/web/next.config.ts`
- Create: `apps/web/src/server/adapter-registry.ts`
- Create: `apps/web/src/server/services/run-lightweight-scan.test.ts`
- Create: `apps/web/src/server/services/run-lightweight-scan.ts`
- Create: `apps/web/src/server/services/source-health.test.ts`
- Create: `apps/web/src/server/services/source-health.ts`
- Create: `apps/web/src/server/services/finalize-stale-runs.ts`

**Interfaces:**
- Consumes: source leases, adapter registry, `ingestScrapeResult`, schedule key
- Produces: `runLightweightScan(input: RunLightweightScanInput): Promise<ScanSummary>`
- Produces: `nextSourceHealth(input: HealthTransitionInput): SourceHealthUpdate`
- Consumed by: cron route and manual source scan action

Create `apps/web/package.json` with name `@job-monitor/web`, private ESM mode, scripts `dev: next dev`, `build: next build`, `start: next start`, and `typecheck: tsc --noEmit`. Set the Next.js output file tracing root to the monorepo root in `next.config.ts`.

Use these service types:

```ts
export type RunLightweightScanInput = {
  trigger: "schedule" | "manual";
  slot: "morning-scan" | "evening-scan";
  requestedSourceId?: string;
  now: Date;
  deadlineMs: number;
  concurrency: number;
  ports: ScanPorts;
};

export type ScanSummary = {
  scanRunId: string;
  skipped: boolean;
  sourcesSucceeded: number;
  sourcesFailed: number;
  newApplyNowJobIds: string[];
  newGoalJobIds: string[];
};

export type HealthTransitionInput = {
  currentStatus: SourceStatus;
  consecutiveFailures: number;
  consecutiveBudgetFailures: number;
  outcome: "success" | "failure" | "policy" | "budget";
};

export type SourceHealthUpdate = {
  status: SourceStatus;
  consecutiveFailures: number;
  consecutiveBudgetFailures: number;
};
```

- [ ] **Step 1: Write failing orchestration tests with fake ports**

Use a fake adapter registry and repository port. Cover:

- same schedule key executes once;
- maximum adapter concurrency is three;
- no new source begins after the 240-second deadline;
- one transient error receives one retry;
- partial results are ingested but never deactivate;
- apply-now IDs accumulate for one scan batch;
- every lease releases in `finally`.

```ts
const summary = await runLightweightScan({
  trigger: "schedule",
  slot: "morning-scan",
  now: new Date("2026-08-26T12:10:00Z"),
  deadlineMs: 240_000,
  concurrency: 3,
  ports: fakePorts,
});
expect(summary).toMatchObject({ skipped: false, sourcesSucceeded: 2, newApplyNowJobIds: [jobId] });
```

- [ ] **Step 2: Write failing health-transition tests**

Assert `healthy -> warning` after one failure, `warning -> failing` after two, success restores healthy, two budget failures produce `cost_blocked`, paused remains paused, and policy/CAPTCHA failures produce `policy_blocked` without retries.

- [ ] **Step 3: Implement health transitions as a pure function**

```ts
export function nextSourceHealth(input: HealthTransitionInput): SourceHealthUpdate {
  if (input.currentStatus === "paused") return {
    status: "paused",
    consecutiveFailures: input.consecutiveFailures,
    consecutiveBudgetFailures: input.consecutiveBudgetFailures,
  };
  if (input.outcome === "success") return { status: "healthy", consecutiveFailures: 0, consecutiveBudgetFailures: 0 };
  if (input.outcome === "policy") return { status: "policy_blocked", consecutiveFailures: input.consecutiveFailures + 1, consecutiveBudgetFailures: 0 };
  if (input.outcome === "budget") {
    const count = input.consecutiveBudgetFailures + 1;
    return { status: count >= 2 ? "cost_blocked" : "warning", consecutiveFailures: input.consecutiveFailures + 1, consecutiveBudgetFailures: count };
  }
  const count = input.consecutiveFailures + 1;
  return { status: count >= 2 ? "failing" : "warning", consecutiveFailures: count, consecutiveBudgetFailures: 0 };
}
```

- [ ] **Step 4: Implement bounded scan orchestration**

Install Next.js runtime dependencies and `p-limit`:

```bash
pnpm --filter @job-monitor/web add next@16.3.3 react@19.2.8 react-dom@19.2.8 p-limit@7.3.1 @job-monitor/config@workspace:* @job-monitor/core@workspace:* @job-monitor/adapters@workspace:* @job-monitor/db@workspace:*
```

Create the scan run before leasing. Resolve adapters from an explicit registry. Set `lastAttemptedAt` before the first adapter call. Wrap retryable adapter calls in two total attempts with bounded jitter. Persist a `source_scan` and health transition for every leased source, including exceptions. On complete success, update `lastSucceededAt` and `lastJobCount`. Pass only schema-validated `ScrapeResult` values to ingestion. Aggregate new IDs on the run; do not send email in this task.

`finalize-stale-runs.ts` finds browser runs whose lease and workflow deadline have expired, marks them partial, and exposes their successfully accumulated apply-now IDs to Task 10 notification finalization.

- [ ] **Step 5: Verify and commit**

```bash
pnpm vitest run apps/web/src/server/services
pnpm typecheck
pnpm lint
git add apps/web pnpm-lock.yaml
git commit -m "feat: orchestrate bounded lightweight scans"
```

---

### Task 10: Resend Outbox, Immediate Batches, and Daily Digest

**Files:**
- Create: `packages/email/package.json`
- Create: `packages/email/tsconfig.json`
- Create: `packages/email/src/types.ts`
- Create: `packages/email/src/immediate-matches-email.test.tsx`
- Create: `packages/email/src/immediate-matches-email.tsx`
- Create: `packages/email/src/daily-digest-email.test.tsx`
- Create: `packages/email/src/daily-digest-email.tsx`
- Create: `packages/email/src/resend-sender.ts`
- Create: `packages/email/src/index.ts`
- Create: `apps/web/src/server/services/notifications.test.ts`
- Create: `apps/web/src/server/services/notifications.ts`
- Create: `apps/web/src/server/services/digest.test.ts`
- Create: `apps/web/src/server/services/digest.ts`

**Interfaces:**
- Produces: `EmailSender.send(message: EmailMessage): Promise<{ messageId: string }>`
- Produces: `finalizeImmediateBatch(db, scanRunId): Promise<void>`
- Produces: `processNotificationOutbox(db, sender, now): Promise<OutboxProcessSummary>`
- Produces: `buildAndQueueDigest(db, input): Promise<{ outboxId: string }>`
- Consumed by: scan finalization, browser completion, stale finalizer, and digest cron

Create `packages/email/package.json` with name `@job-monitor/email`, private ESM source export `./src/index.ts`, `build` and `typecheck` scripts, and no database dependency.

Reference: [Resend idempotency keys](https://resend.com/docs/dashboard/emails/idempotency-keys).

```ts
export type OutboxProcessSummary = { claimed: number; delivered: number; failed: number };
export type DigestWindow = { from: Date; to: Date; denverLocalDate: string };
```

- [ ] **Step 1: Write failing email render tests**

Render each React Email component to HTML and plain text. Assert immediate output includes company, title, seniority, location, both qualification headings, compensation when supplied, application URL, and dashboard URL. Assert the empty daily digest contains “No new jobs” plus source health totals.

```tsx
const html = await render(
  <ImmediateMatchesEmail
    generatedAt="2026-08-26T12:10:00Z"
    jobs={[fixtureEmailJob]}
  />,
);
expect(html).toContain("Software Engineer II");
expect(html).toContain("Minimum requirements");
expect(html).not.toContain("<script");
```

- [ ] **Step 2: Write failing outbox behavior tests**

Cover one immediate record for multiple discovered standard jobs, no immediate record for goal jobs, idempotent repeated finalization, a failed sender scheduled for retry, successful delivery recording the Resend ID, and a digest interval beginning at the previous successful digest.

```ts
await finalizeImmediateBatch(testDb, scanRunId);
await finalizeImmediateBatch(testDb, scanRunId);
expect(await countOutbox(testDb, "immediate")).toBe(1);
```

- [ ] **Step 3: Implement pure email templates and sender port**

Install React Email and Resend:

```bash
pnpm --filter @job-monitor/email add @react-email/components@1.0.12 @react-email/render resend@6.24.0 react@19.2.8 @job-monitor/core@workspace:*
```

Keep templates pure. Use this port so tests never call Resend:

```ts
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
```

`createResendSender(apiKey)` passes `message.idempotencyKey` as the SDK's second-argument `idempotencyKey` option to `resend.emails.send`. Treat a response with `error` or missing `data.id` as a failure. Test that retries use the identical key and payload; a concurrent-idempotency 409 remains retryable, while a mismatched-payload 409 is terminal and visible in notification history.

- [ ] **Step 4: Implement immediate batch finalization and delivery**

Query `discovered` apply-now job events for the scan. Sort job IDs, derive `immediate:<scanRunId>:<sha256(sortedIds)>`, and insert one outbox row. An empty set performs no insert.

`processNotificationOutbox` atomically claims up to 10 due rows for five minutes, renders from the persisted payload, sends, writes one `notifications` row, and marks delivered. On failure, clear the lock and set `nextAttemptAt` to 5 minutes, 30 minutes, 2 hours, then 12 hours based on attempt number. After five attempts, retain status `failed` and continue showing it in the dashboard without automatic retry.

- [ ] **Step 5: Implement digest interval and payload**

The interval starts at the last delivered digest timestamp, or 24 hours before `now` for the first digest. Query discovered standard/goal events, inactivated events, source status counts, and unhealthy source diagnostics. Derive `digest:<denver-local-date>` so duplicate cron delivery cannot queue twice. Always queue the digest, including the empty state.

- [ ] **Step 6: Verify and commit**

```bash
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:55432/job_monitor pnpm vitest run packages/email apps/web/src/server/services/notifications.test.ts apps/web/src/server/services/digest.test.ts
pnpm typecheck
pnpm lint
git add packages/email apps/web pnpm-lock.yaml
git commit -m "feat: deliver immediate and digest email"
```

---

### Task 11: Google Authentication and Protected Web Endpoints

**Files:**
- Create: `apps/web/app/layout.tsx`
- Create: `apps/web/app/globals.css`
- Create: `apps/web/app/signin/page.tsx`
- Create: `apps/web/app/api/auth/[...nextauth]/route.ts`
- Create: `apps/web/src/auth.ts`
- Create: `apps/web/src/server/http/authorization.test.ts`
- Create: `apps/web/src/server/http/authorization.ts`
- Create: `apps/web/src/server/http/responses.ts`
- Create: `apps/web/src/server/services/create-source.test.ts`
- Create: `apps/web/src/server/services/create-source.ts`
- Create: `apps/web/app/api/cron/scan-lightweight/route.ts`
- Create: `apps/web/app/api/cron/digest/route.ts`
- Create: `apps/web/app/api/internal/scraper/sources/route.ts`
- Create: `apps/web/app/api/internal/scraper/ingest/route.ts`
- Create: `apps/web/app/api/internal/scraper/complete/route.ts`
- Create: `apps/web/src/server/http/routes.test.ts`

**Interfaces:**
- Produces: Auth.js `auth`, `handlers`, `signIn`, `signOut`
- Produces: `requireAdmin()` for server components/actions
- Produces: `requireBearer(request, expectedSecret): void`
- Produces: protected cron and scraper API contracts
- Produces: `createSourceFromUrl(input): Promise<SourceWithCompany>`

- [ ] **Step 1: Write failing authorization tests**

Test constant-time bearer comparison, missing/incorrect authorization returning 401, Google profiles with unverified email denied, verified non-admin email denied, and case-insensitive exact admin email accepted.

```ts
expect(canGoogleProfileSignIn(
  { email: "OWNER@example.com", email_verified: true },
  "owner@example.com",
)).toBe(true);
```

- [ ] **Step 2: Implement Auth.js without a database session adapter**

Install and configure Auth.js:

```bash
pnpm --filter @job-monitor/web add next-auth@5.0.0-beta.32
```

Use Google provider, JWT sessions, and only default OpenID/email/profile scopes. In `signIn`, require `profile.email_verified === true` and normalized equality with `ADMIN_EMAIL`. `requireAdmin` calls `auth()` and redirects unauthenticated page requests to `/signin`.

The dashboard layout in Task 13 will call `requireAdmin`; every mutation and API route independently enforces its own guard.

- [ ] **Step 3: Write failing source-onboarding service tests**

Inject URL validation and detection. Assert name and URL are both required, a private URL is rejected before detection, the company and source are created in one transaction, goal kind persists, and detection diagnostics/status are saved when unsupported.

- [ ] **Step 4: Implement source onboarding**

```ts
export type CreateSourceFromUrlInput = {
  companyName: string;
  companyKind: "standard" | "goal";
  sourceName: string;
  url: string;
};
```

Normalize the company name for duplicate lookup but preserve display casing. Call `validatePublicHttpsUrl`, then `detectSource`; persist detected adapter/runtime, effective adapter/runtime, config, and classification diagnostics. Unsupported detection creates an inactive `unsupported` source so the owner can inspect and override it. A later manual override records override fields separately, revalidates its configuration, and may activate the source without erasing the original detection result.

- [ ] **Step 5: Define and test scraper endpoint contracts**

Use these HTTP shapes:

```text
POST /api/internal/scraper/sources
  request:  { trigger: "schedule" | "manual", requestedSourceId?: uuid }
  response: { scanRunId, sources: SourceAssignment[] }

POST /api/internal/scraper/ingest
  request:  { scanRunId, sourceId, result: ScrapeResult }
  response: { accepted, summary: IngestSummary }

POST /api/internal/scraper/complete
  request:  { scanRunId, finishedAt, workerSummary }
  response: { finalized, notificationQueued }
```

Tests must reject invalid Zod payloads with 400, wrong bearer secret with 401, a source not leased to the scan with 409, and duplicate completion with the same successful response.

- [ ] **Step 6: Implement internal and cron routes**

Scraper source assignment creates an idempotent browser run, leases only active `github_actions` sources, and returns no database fields beyond the adapter input. Ingest validates `ScrapeResult`, confirms matching source/lease IDs, calls Task 6, records the source outcome, and applies Task 9 health transitions. Completion calls `completeScanRun`, Task 10 `finalizeImmediateBatch`, and `processNotificationOutbox` so browser discoveries email immediately. Stale completion returns the already finalized outcome.

Cron routes first validate Vercel's `Authorization: Bearer <CRON_SECRET>`, then check the Denver slot from Task 4. A nonmatching daylight/standard-time duplicate returns `{ skipped: true, reason: "outside_local_slot" }`. Both cron routes finalize stale browser runs before their primary work. The scan route runs Task 9 then finalizes/delivers notifications. The digest route builds the digest then processes the outbox.

- [ ] **Step 7: Verify and commit**

```bash
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:55432/job_monitor pnpm vitest run apps/web/src/server/http apps/web/src/server/services/create-source.test.ts
pnpm --filter @job-monitor/web build
pnpm typecheck
pnpm lint
git add apps/web pnpm-lock.yaml
git commit -m "feat: protect dashboard and ingestion routes"
```

---

### Task 12: Functional Playwright Worker and GitHub Workflow

**Files:**
- Create: `apps/scraper/package.json`
- Create: `apps/scraper/tsconfig.json`
- Create: `apps/scraper/src/api-client.test.ts`
- Create: `apps/scraper/src/api-client.ts`
- Create: `apps/scraper/src/browser-adapter.test.ts`
- Create: `apps/scraper/src/browser-adapter.ts`
- Create: `apps/scraper/src/request-policy.ts`
- Create: `apps/scraper/src/run.test.ts`
- Create: `apps/scraper/src/run.ts`
- Create: `apps/scraper/src/cli.ts`
- Create: `apps/scraper/src/fixtures/rendered-board.html`
- Create: `.github/workflows/browser-scan.yml`

**Interfaces:**
- Consumes: Task 11 protected scraper API and Task 2 contracts
- Produces: `createScraperApiClient(env): ScraperApiClient`
- Produces: `scrapeBrowserSource(browser, assignment): Promise<ScrapeResult>`
- Produces: `runBrowserScan(input): Promise<WorkerSummary>`

Create `apps/scraper/package.json` with name `@job-monitor/scraper`, private ESM mode, scripts `build: tsc --noEmit`, `typecheck: tsc --noEmit`, and `scan: tsx src/cli.ts`. The scan script uses the root workspace's pinned `tsx@4.23.12` binary.

- [ ] **Step 1: Write failing API-client tests**

Mock fetch and assert every request uses HTTPS `APP_URL`, `Authorization: Bearer <SCRAPER_INGEST_SECRET>`, JSON content type, Zod response validation, a 30-second timeout, and no database/Resend configuration.

- [ ] **Step 2: Implement the protected API client**

```ts
export interface ScraperApiClient {
  createRun(input: { trigger: "schedule" | "manual"; requestedSourceId?: string }): Promise<BrowserAssignments>;
  ingest(input: BrowserIngestRequest): Promise<BrowserIngestResponse>;
  complete(input: BrowserCompleteRequest): Promise<BrowserCompleteResponse>;
}
```

Import `BrowserAssignments`, `BrowserIngestRequest`, `BrowserIngestResponse`, `BrowserCompleteRequest`, and `BrowserCompleteResponse` from `@job-monitor/core`; do not redeclare wire types in the worker.

All non-2xx responses include status and a response excerpt capped at 500 characters; never echo the bearer token.

- [ ] **Step 3: Write failing rendered extraction and request-policy tests**

Launch Chromium against a local HTTPS fixture server through a test-only loopback resolver and a test-only `ignoreHTTPSErrors` browser context. Assert extraction after client-side rendering, selector-configured cards, description-page navigation, pagination, popup denial, CAPTCHA detection, and aborting a subrequest whose hostname resolves privately. Production code must reject HTTP and must not enable either test override.

```ts
expect(await scrapeBrowserSource(browser, assignment)).toMatchObject({
  complete: true,
  jobs: [{ title: "Web Developer", canonicalUrl: expect.stringMatching(/^https:/) }],
});
```

- [ ] **Step 4: Implement a bounded generic Playwright adapter**

Install Playwright and shared packages:

```bash
pnpm --filter @job-monitor/scraper add playwright@1.62.1 p-limit@7.3.1 @job-monitor/config@workspace:* @job-monitor/core@workspace:* @job-monitor/adapters@workspace:*
```

Use only Chromium. Before navigation, validate the page URL. Register `context.route("**/*")`; for every HTTP(S) request, resolve and validate the destination before `route.continue()`, and abort all other schemes except `data:` images. Deny downloads and popups. The production adapter cannot enable the test-only loopback override.

Prefer rendered JSON-LD by passing `page.content()` to the static parser. Otherwise use selector configuration equivalent to `StaticHtmlConfig`, navigate detail links within the four-minute source budget, and cap pagination at 25 pages. Detect common CAPTCHA/access-denied text and return `policy_disallowed` or `captcha_detected` without retrying.

- [ ] **Step 5: Write failing worker-budget tests**

With fake adapters and a fake clock, assert maximum concurrency two, one retry only for retryable failures, four-minute source abort, 20-minute run abort, completion called in `finally`, and source-level failures included in `workerSummary` without preventing other sources.

- [ ] **Step 6: Implement worker orchestration and CLI**

`runBrowserScan` calls `createRun`, processes assignments with concurrency two, posts every result independently, and calls `complete` exactly once. The CLI parses optional `--source-id`, returns exit code 1 only for worker/infrastructure failure, and always closes Chromium.

- [ ] **Step 7: Add the scheduled/manual GitHub workflow**

```yaml
name: Browser job-board scan
on:
  schedule:
    - cron: "0 6 * * *"
      timezone: "America/Denver"
    - cron: "0 17 * * *"
      timezone: "America/Denver"
  workflow_dispatch:
    inputs:
      source_id:
        description: Optional source UUID
        required: false
        type: string
concurrency:
  group: browser-job-board-scan
  cancel-in-progress: false
jobs:
  scan:
    timeout-minutes: 20
    runs-on: ubuntu-latest
    env:
      APP_URL: ${{ secrets.APP_URL }}
      SCRAPER_INGEST_SECRET: ${{ secrets.SCRAPER_INGEST_SECRET }}
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
        with: { version: 9.12.0 }
      - uses: actions/setup-node@v4
        with: { node-version: 22, cache: pnpm }
      - run: pnpm install --frozen-lockfile
      - run: pnpm --filter @job-monitor/scraper exec playwright install --with-deps chromium
      - name: Run scheduled or all-source scan
        if: ${{ inputs.source_id == '' }}
        run: pnpm --filter @job-monitor/scraper scan
      - name: Run one manually selected source
        if: ${{ inputs.source_id != '' }}
        run: pnpm --filter @job-monitor/scraper scan -- --source-id="${{ inputs.source_id }}"
```

- [ ] **Step 8: Verify and commit**

```bash
pnpm --filter @job-monitor/scraper exec playwright install chromium
pnpm vitest run apps/scraper
pnpm --filter @job-monitor/scraper build
pnpm typecheck
pnpm lint
git add apps/scraper .github/workflows/browser-scan.yml pnpm-lock.yaml
git commit -m "feat: run browser sources in GitHub Actions"
```

---

### Task 13: Dashboard Overview and Source Management

**Files:**
- Create: `apps/web/app/(dashboard)/layout.tsx`
- Create: `apps/web/app/(dashboard)/page.tsx`
- Create: `apps/web/app/(dashboard)/sources/page.tsx`
- Create: `apps/web/app/(dashboard)/sources/new/page.tsx`
- Create: `apps/web/app/(dashboard)/sources/[sourceId]/page.tsx`
- Create: `apps/web/app/(dashboard)/sources/actions.ts`
- Create: `apps/web/components/app-nav.tsx`
- Create: `apps/web/components/health-badge.tsx`
- Create: `apps/web/components/source-form.tsx`
- Create: `apps/web/components/source-table.tsx`
- Create: `apps/web/components/stat-card.tsx`
- Create: `apps/web/components/source-form.test.tsx`
- Create: `apps/web/app/(dashboard)/sources/actions.test.ts`

**Interfaces:**
- Consumes: `requireAdmin`, source CRUD/classification, scan summaries
- Produces: authenticated overview and full source-management workflow
- Produces: server actions `createSourceAction`, `updateSourceAction`, `reclassifySourceAction`, `pauseSourceAction`, `archiveSourceAction`, `scanSourceNowAction`

- [ ] **Step 1: Write failing component and action tests**

Use Testing Library for the form. Assert both company and URL are required, company kind defaults to standard, detected and effective adapter/runtime plus status diagnostics render, invalid action input returns field errors, manual reclassification validates its adapter config and can reset to detection defaults, pause/archive require an admin session, and lightweight scan-now invokes Task 9 for only that source.

```tsx
render(<SourceForm action={action} />);
await user.click(screen.getByRole("button", { name: "Add source" }));
expect(await screen.findByText("Company name is required")).toBeVisible();
expect(screen.getByText("Career URL is required")).toBeVisible();
```

- [ ] **Step 2: Implement the protected dashboard shell**

The dashboard layout calls `requireAdmin()` and renders navigation for Overview, Sources, Jobs, Scan history, and Notifications. Build a responsive, accessible interface using semantic HTML and `globals.css`; do not add a component framework. Include visible focus states, labelled forms, table captions, empty states, and status text in addition to color.

- [ ] **Step 3: Implement overview queries and cards**

Show last lightweight scan, last browser scan, last successful digest, new standard jobs, new goal jobs, all seven source-health totals, and a list of sources requiring attention. Every timestamp renders in `America/Denver` with its timezone abbreviation.

- [ ] **Step 4: Implement source pages and server actions**

The list columns are company, URL, effective adapter, effective runtime, status, last attempt, last success, duration, observed jobs, and last match. New/edit forms use a shared Zod schema. The detail page shows detection confidence/diagnostics and provides explicit adapter/runtime override controls plus “Reset to detected values”; changing classification never rewrites prior scan records. Mutations call `requireAdmin`, execute repository/service functions, and `revalidatePath` only after success.

Lightweight sources show “Scan now.” Browser sources show a link to the repository's `browser-scan.yml` workflow with instructions to enter the source UUID. Construct the link from Vercel's read-only `VERCEL_GIT_REPO_OWNER` and `VERCEL_GIT_REPO_SLUG` system variables; if either is unavailable, show the copyable source UUID and manual GitHub navigation instructions without a broken link. Archive uses a confirmation form and preserves history.

- [ ] **Step 5: Verify accessibility and commit**

```bash
pnpm --filter @job-monitor/web add -D @testing-library/react@16.3.2 @testing-library/user-event @testing-library/jest-dom jsdom@30.0.1
pnpm vitest run apps/web/components apps/web/app/'(dashboard)'/sources
pnpm --filter @job-monitor/web build
pnpm typecheck
pnpm lint
git add apps/web pnpm-lock.yaml
git commit -m "feat: add private source dashboard"
```

---

### Task 14: Jobs, Version History, Scans, and Notification Views

**Files:**
- Create: `apps/web/app/(dashboard)/jobs/page.tsx`
- Create: `apps/web/app/(dashboard)/jobs/[jobId]/page.tsx`
- Create: `apps/web/app/(dashboard)/scans/page.tsx`
- Create: `apps/web/app/(dashboard)/scans/[scanRunId]/page.tsx`
- Create: `apps/web/app/(dashboard)/notifications/page.tsx`
- Create: `apps/web/components/job-filters.tsx`
- Create: `apps/web/components/job-table.tsx`
- Create: `apps/web/components/qualification-section.tsx`
- Create: `apps/web/components/diagnostic-list.tsx`
- Create: `apps/web/src/server/queries/dashboard.ts`
- Create: `apps/web/src/server/queries/dashboard.test.ts`
- Create: `apps/web/components/job-table.test.tsx`

**Interfaces:**
- Consumes: jobs, versions, events, source scans, diagnostics, notifications
- Produces: searchable/filterable job history and operational detail pages

Define and validate filters before constructing queries:

```ts
export type JobFilters = {
  query?: string;
  companyId?: string;
  companyKind?: "standard" | "goal";
  active?: boolean;
  titleFamily?: string;
  seniority?: string;
  firstSeenFrom?: Date;
  firstSeenTo?: Date;
  cursor?: string;
};
```

- [ ] **Step 1: Write failing dashboard-query tests**

Seed active/inactive, standard/goal, multiple-company, and varied title-family jobs. Assert text search, exact company, company kind, active state, title family, seniority, and first-seen range filters compose safely; unknown filter values return validation errors; pagination uses a stable `(firstSeenAt, id)` cursor.

- [ ] **Step 2: Implement focused dashboard queries**

Export:

```ts
listDashboardJobs(db, filters: JobFilters): Promise<PaginatedJobs>
getDashboardJob(db, jobId: string): Promise<JobDetail | null>
listScanRuns(db, cursor?: string): Promise<PaginatedScanRuns>
getScanRunDetail(db, scanRunId: string): Promise<ScanRunDetail | null>
listNotifications(db, cursor?: string): Promise<PaginatedNotifications>
```

Limit pages to 50 rows. Return view models, not raw Drizzle rows. Job detail includes ordered versions and events; scan detail includes every source outcome and diagnostic; notification rows include attempts, Resend ID, and final error.

- [ ] **Step 3: Write failing job-table and qualification tests**

Assert location is always visible, seniority `unknown` renders “Not specified,” minimum and preferred groups have separate headings, low confidence shows an extraction warning, inactive jobs show last-seen/inactive dates, and external application links use `rel="noreferrer noopener"`.

- [ ] **Step 4: Implement the five views**

Jobs page synchronizes filters to query parameters and gets company options from the database. Job detail renders safe normalized HTML, requirements, preferred qualifications, description, structured compensation plus source text, locations, direct application link, match reasons, observation timeline, and content versions. Scan pages display duration/count/completeness and diagnostic category/message. Notification history displays pending, delivered, and failed records with retry counts.

- [ ] **Step 5: Verify and commit**

```bash
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:55432/job_monitor pnpm vitest run apps/web/src/server/queries apps/web/components/job-table.test.tsx
pnpm --filter @job-monitor/web build
pnpm typecheck
pnpm lint
git add apps/web
git commit -m "feat: show job and operations history"
```

---

### Task 15: Starter Sources, Cron Configuration, CI, and Self-hosting Documentation

**Files:**
- Create: `apps/web/src/server/seed.test.ts`
- Create: `apps/web/src/server/seed.ts`
- Create: `apps/web/src/server/seed-cli.ts`
- Create: `apps/web/vercel.json`
- Create: `.github/workflows/ci.yml`
- Create: `.github/workflows/live-smoke.yml`
- Create: `apps/web/e2e/job-monitor.spec.ts`
- Create: `apps/web/playwright.config.ts`
- Create: `README.md`
- Create: `docs/self-hosting.md`
- Create: `docs/operations.md`
- Modify: `package.json`

**Interfaces:**
- Produces: idempotent `pnpm db:seed`
- Produces: six daylight-saving-safe Vercel cron entries
- Produces: CI, opt-in live smoke, complete self-hosting path, and release verification

- [ ] **Step 1: Write a failing idempotent seed test**

Call the seed twice against the test database with detection stubbed to deterministic results. Assert ten companies, ten sources, exact standard/goal kinds, and no duplicates.

Use these verified entry URLs:

```ts
export const STARTER_SOURCES = [
  { company: "Adobe", kind: "standard", url: "https://careers.adobe.com/us/en" },
  { company: "Western Governors University (WGU)", kind: "standard", url: "https://jobs.wgu.edu/" },
  { company: "Podium", kind: "standard", url: "https://job-boards.greenhouse.io/podium81" },
  { company: "Domo", kind: "standard", url: "https://www.domo.com/company/careers" },
  { company: "Instructure", kind: "standard", url: "https://www.instructure.com/about/careers" },
  { company: "Canopy", kind: "standard", url: "https://www.getcanopy.com/careers/" },
  { company: "Amazon", kind: "goal", url: "https://www.amazon.jobs/en/search" },
  { company: "Apple", kind: "goal", url: "https://jobs.apple.com/en-us/search" },
  { company: "Netflix", kind: "goal", url: "https://jobs.netflix.com/" },
  { company: "Google", kind: "goal", url: "https://www.google.com/about/careers/applications/jobs/results?hl=en_US" },
] as const;
```

The production seed calls `createSourceFromUrl`, so each URL is revalidated and classified at deployment time. An unavailable source is retained as unsupported with diagnostics instead of aborting the other seeds. Meta is absent.

Add these root scripts:

```json
{
  "db:generate": "pnpm --filter @job-monitor/db db:generate",
  "db:migrate": "pnpm --filter @job-monitor/db db:migrate",
  "db:seed": "pnpm exec tsx apps/web/src/server/seed-cli.ts"
}
```

- [ ] **Step 2: Add daylight-saving-safe Vercel cron configuration**

Create six once-daily entries, using distinct query strings so Vercel registers each job:

```json
{
  "$schema": "https://openapi.vercel.sh/vercel.json",
  "crons": [
    { "path": "/api/cron/scan-lightweight?slot=morning-scan&offset=mdt", "schedule": "0 12 * * *" },
    { "path": "/api/cron/scan-lightweight?slot=morning-scan&offset=mst", "schedule": "0 13 * * *" },
    { "path": "/api/cron/scan-lightweight?slot=evening-scan&offset=mdt", "schedule": "0 23 * * *" },
    { "path": "/api/cron/scan-lightweight?slot=evening-scan&offset=mst", "schedule": "0 0 * * *" },
    { "path": "/api/cron/digest?slot=daily-digest&offset=mdt", "schedule": "0 0 * * *" },
    { "path": "/api/cron/digest?slot=daily-digest&offset=mst", "schedule": "0 1 * * *" }
  ]
}
```

The route ignores `offset` except as a unique path and trusts only the actual Denver-local time gate.

- [ ] **Step 3: Add CI and isolated live smoke workflows**

CI runs formatting, linting, types, unit/integration tests with a Postgres service, both production builds, email renders, and dashboard Playwright tests. Cache pnpm and Playwright. Use least-privilege `permissions: contents: read`.

The manual `live-smoke.yml` accepts a source URL, invokes adapters with `trigger: live_smoke`, prints only counts/diagnostic categories, writes no production database records, and never sends email. It requires the same URL policy and does not accept credentials for a target site.

- [ ] **Step 4: Write the end-to-end acceptance test**

Run the web app with test authentication, test Postgres, a fixture job board, and a fake email sender. The test:

1. Adds a standard source through the dashboard.
2. Runs a manual lightweight scan.
3. Sees a new software job and separate qualifications.
4. Confirms one immediate batch in notification history.
5. Changes fixture content and observes one job version.
6. Removes the fixture job and confirms it remains active after an incomplete scan.
7. Performs a complete scan and confirms inactive history.
8. Adds a goal source and confirms its job appears only in the digest.

- [ ] **Step 5: Write exact self-hosting and operations guides**

`README.md` gives the product overview, architecture diagram, $0 constraint, quick local commands, and links to the approved spec and plan.

`docs/self-hosting.md` walks through: create a private repository from the template; install the Neon Vercel integration; create Google web OAuth credentials and exact local/production callback URLs; create a 32-byte Auth.js secret; create Resend and confirm the recipient restriction; add every `.env.example` variable; add only `APP_URL` and `SCRAPER_INGEST_SECRET` to GitHub; migrate; seed; dry-run both runtimes; test digest; verify Google denial with another account.

`docs/operations.md` documents every source status and diagnostic, manual scans, browser workflow dispatch, retry behavior, daylight-saving schedules, GitHub's 20-minute cap, the 1,240-minute monthly worst case, source re-enable procedure, secret rotation, database migration rollback policy, and how to export normalized jobs for future local-model analysis.

- [ ] **Step 6: Run the complete release verification**

```bash
docker compose -f docker-compose.test.yml up -d --wait
pnpm format:check
pnpm lint
pnpm typecheck
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:55432/job_monitor pnpm test
pnpm build
pnpm --filter @job-monitor/web exec playwright test
git status --short
```

Expected: every command exits 0; the browser scan and web production builds succeed; the end-to-end test covers both notification categories; `git status --short` lists only the intended Task 15 files.

- [ ] **Step 7: Commit**

```bash
git add apps/web/src/server/seed.ts apps/web/src/server/seed.test.ts apps/web/src/server/seed-cli.ts apps/web/vercel.json apps/web/e2e apps/web/playwright.config.ts .github/workflows README.md docs/self-hosting.md docs/operations.md package.json pnpm-lock.yaml
git commit -m "docs: finish self-hosted job monitor release"
```

---

## Final Release Checklist

- [ ] Confirm all 13 acceptance criteria in the design spec have a passing automated test or an explicit manual verification step.
- [ ] Confirm a second full scan produces no duplicate job, version, event, outbox, or notification records.
- [ ] Confirm a failed and a suspicious zero-result source leave existing jobs active.
- [ ] Confirm the non-admin Google account cannot load pages or invoke mutations.
- [ ] Confirm GitHub Actions secrets contain neither `DATABASE_URL` nor `RESEND_API_KEY`.
- [ ] Confirm one immediate email contains all new standard jobs in a scan and no goal jobs.
- [ ] Confirm an empty daily digest is delivered and reports source health.
- [ ] Confirm the README's free-tier calculation matches configured timeouts.
- [ ] Confirm source URLs and starter URLs are still current on release day; update only seed values and their fixture expectations if an official company URL changed.
- [ ] Run `git diff --check` and the complete Task 15 verification command immediately before handoff.
