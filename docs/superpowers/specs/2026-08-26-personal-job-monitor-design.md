# Personal Job Monitor V1 Design

**Date:** 2026-08-26
**Status:** Approved in conversation
**Audience:** Implementers and self-hosting users

## 1. Purpose

Personal Job Monitor is a private, single-user application that watches a curated set of company career sites, records software-development jobs, and emails the owner when relevant postings appear. It is distributed as a public GitHub template, but every deployment is an independent personal instance rather than a shared job board.

The first deployment targets these standard companies:

- Adobe
- Western Governors University (WGU)
- Podium
- Domo
- Instructure
- Canopy

It also targets these goal companies:

- Amazon
- Apple
- Netflix
- Google

Meta is intentionally omitted.

## 2. V1 Goals

V1 must:

- Run for $0 per month under normal personal usage.
- Scan configured career sites twice daily, around 6:00 AM and 5:00 PM in `America/Denver`.
- Send one immediate batch email when a completed scan discovers new standard-company matches.
- Send a health and job digest around 6:00 PM daily.
- Collect goal-company jobs without generating immediate alerts for them.
- Preserve historical job data after postings disappear.
- Store minimum requirements and preferred qualifications separately when the source document supports a reliable split.
- Show source health, scan history, jobs, and notification history in a private dashboard.
- Allow the owner to add, edit, pause, archive, and diagnose company sources.
- Support public ATS APIs and static pages in Vercel, plus JavaScript-heavy pages through a functional Playwright worker in GitHub Actions.
- Fail visibly when a source is unsupported, policy-blocked, or cannot be scraped within the free execution budget.

## 3. Non-goals

V1 will not:

- Serve multiple users from one deployment.
- Provide public job listings, accounts, subscriptions, or billing.
- Filter jobs by geography, programming language, framework, or résumé fit.
- Generate AI-written career advice or skill-gap analysis.
- Run local language models in Vercel or GitHub Actions.
- Automatically discover a career site from only a company name.
- Apply to jobs on the user's behalf.
- Log in to career sites, solve CAPTCHAs, evade deliberate blocking, or bypass access controls.
- Depend on a paid browser or scraping service.

Location, compensation, seniority, descriptions, and qualifications are collected and surfaced, but only the title family and company category affect V1 matching and notification behavior.

## 4. Constraints and Service Choices

- **Web hosting and lightweight scans:** Vercel Hobby.
- **Browser scans:** GitHub Actions using a private repository created from the public template.
- **Database:** Neon Postgres through the Vercel Marketplace, using its free plan.
- **Authentication:** Auth.js with Google OpenID Connect.
- **Email:** Resend free plan.
- **Language:** TypeScript.
- **Browser automation:** Playwright with Chromium.
- **Database access:** Drizzle ORM and checked-in SQL migrations.
- **Package management:** pnpm workspaces. A task orchestrator is not required for V1.

The Vercel Hobby function ceiling is five minutes. Vercel cron schedules use UTC and may run at any time within the configured hour. GitHub Free includes 2,000 Actions minutes per month for private repositories. The browser workflow is capped so two daily runs remain below that allowance.

## 5. Repository and Deployment Architecture

```text
apps/
  web/          Next.js dashboard, server endpoints, cron handlers
  scraper/      Playwright command-line worker

packages/
  adapters/     ATS, static HTML, and browser adapter contracts
  core/         validation, normalization, title matching, extraction
  db/           Drizzle schema, migrations, and repository functions
  email/        Resend client and email templates
  config/       shared environment and runtime configuration
```

`apps/web` deploys to Vercel. It is the only component that receives database and Resend credentials. It owns the dashboard, Google authentication, lightweight source scans, ingestion, persistence, matching, notification delivery, and digest generation.

`apps/scraper` runs as a scheduled or manually dispatched GitHub Actions workflow. It receives only the application URL and a dedicated scraper ingestion secret. It asks the web app for active browser sources, runs Playwright, and posts one source result at a time to the protected ingestion endpoint. It never receives Neon or Resend credentials.

Both runtimes produce the same versioned `ScrapedJob` contract. Moving a source from a static adapter to a browser adapter therefore does not alter the database schema or notification pipeline.

```mermaid
flowchart LR
    V["Vercel cron"] --> W["Web app"]
    G["GitHub Actions"] --> P["Playwright worker"]
    P -->|"signed source results"| W
    W --> A["ATS and static sources"]
    P --> B["Browser sources"]
    W --> N["Neon Postgres"]
    W --> R["Resend"]
    U["Google-authenticated owner"] --> W
```

## 6. Component Boundaries

### 6.1 Web app

The web app exposes:

- Authenticated dashboard routes.
- Authenticated source and job management actions.
- `/api/cron/scan-lightweight` for Vercel cron.
- `/api/cron/digest` for Vercel cron.
- `/api/internal/scraper/sources` for the Playwright worker to create a browser scan and obtain active assignments.
- `/api/internal/scraper/ingest` for one-source-at-a-time browser results.
- `/api/internal/scraper/complete` to finalize a browser scan and release its immediate notification batch.
- A manual lightweight scan action from the dashboard.

Cron routes require `CRON_SECRET`. Scraper routes require `SCRAPER_INGEST_SECRET`. Dashboard mutations require a valid Google-authenticated session whose verified email equals `ADMIN_EMAIL` after case normalization.

### 6.2 Browser worker

The worker:

1. Creates a browser scan run and fetches active source assignments.
2. Runs sources sequentially or with a maximum concurrency of two.
3. Uses Chromium with bounded navigation, rendering, and extraction timeouts.
4. Produces the common adapter result with completeness and diagnostics.
5. Posts each result independently so one large or broken source does not discard completed work.
6. Posts a completion summary that finalizes the scan-level notification batch.
7. Exits nonzero when infrastructure fails, while source-level failures are reported normally to the web app.

The workflow supports both `schedule` and `workflow_dispatch`. The dashboard links to the manual workflow for browser sources; V1 does not store a GitHub personal access token or dispatch workflows from Vercel.

### 6.3 Shared adapter interface

Every adapter implements a contract equivalent to:

```ts
interface SourceAdapter {
  detect(input: SourceProbe): Promise<DetectionResult>;
  scrape(source: SourceConfig): Promise<ScrapeResult>;
}

interface ScrapeResult {
  sourceId: string;
  adapterVersion: string;
  startedAt: string;
  finishedAt: string;
  complete: boolean;
  jobs: ScrapedJob[];
  diagnostics: Diagnostic[];
}
```

`complete` is true only when the adapter confirms that all available pagination or result groups were processed. Only a complete successful result may deactivate jobs that were not observed.

V1 adapters are:

- Greenhouse public Job Board API.
- Lever public Postings API.
- Ashby public Job Postings API.
- Static HTML and embedded structured-data adapter.
- Playwright browser adapter with site-specific selectors or strategies.

The source record stores the detected adapter, assigned runtime, adapter configuration, and an optional manual override.

## 7. Source Onboarding and Classification

Adding a source requires both a company name and an HTTPS career or job-board URL. Automatic discovery from only a company name is not supported.

On creation, the application:

1. Validates the URL and performs SSRF checks.
2. Recognizes known ATS URL patterns.
3. Probes supported structured endpoints and embedded job data.
4. Attempts a static HTML classification when appropriate.
5. Assigns the Playwright runtime when the page genuinely requires browser rendering.
6. Stores useful diagnostics when no supported strategy succeeds.

The owner may override adapter and runtime classification. The starter seed contains verified URLs for the six standard and four goal companies at release time.

The dashboard's delete action archives a source instead of physically deleting it. Historical jobs and scan records remain available.

## 8. Data Model

### 8.1 `companies`

- `id`
- `name`
- `kind`: `standard` or `goal`
- `notes`
- `created_at`, `updated_at`, `archived_at`

### 8.2 `sources`

- `id`, `company_id`
- `name`, `url`
- `adapter_type`, `adapter_config`, `adapter_version`
- `runtime`: `vercel` or `github_actions`
- `status`
- `active`
- `last_attempted_at`, `last_succeeded_at`, `last_match_at`
- `last_job_count`, `consecutive_failures`
- `lease_expires_at`
- `created_at`, `updated_at`, `archived_at`

Source statuses are `healthy`, `warning`, `failing`, `unsupported`, `policy_blocked`, `cost_blocked`, and `paused`.

### 8.3 `jobs`

- `id`, `source_id`, `company_id`
- `source_job_id`
- `canonical_url`
- `title`
- `title_family`
- `seniority`
- `locations` as structured JSON
- `remote_status`
- normalized compensation fields plus source text
- current normalized description
- current minimum requirements
- current preferred qualifications
- qualification extraction confidence
- `first_seen_at`, `last_seen_at`, `inactive_at`
- `active`
- `content_hash`
- timestamps

The primary deduplication key is `(source_id, source_job_id)` when the source supplies a stable ID. Otherwise the fallback is `(source_id, normalized_canonical_url)`. Database uniqueness constraints enforce both applicable cases.

### 8.4 `job_versions`

A version is inserted only when the normalized content hash changes. It contains the normalized description, minimum requirements, preferred qualifications, compensation, locations, extraction confidence, source timestamps, and observation time. Raw page HTML is not retained.

### 8.5 Scan and notification records

- `scan_runs`: logical trigger, runtime, schedule slot, timestamps, totals, and outcome.
- `source_scans`: source, scan run, adapter, timing, observed count, completeness, status, and diagnostics.
- `notification_outbox`: type, idempotency key, payload, attempts, and next retry time.
- `notifications`: type, related scan/job IDs, recipient, delivery status, Resend message ID, and timestamps.

## 9. Normalization and Qualification Extraction

Adapters return sanitized content. The core normalizer:

- Canonicalizes URLs while retaining identifiers needed by the application link.
- Converts descriptions to safe normalized HTML and plain text.
- Normalizes whitespace without changing wording.
- Extracts structured locations and compensation when present.
- Detects seniority for display only.
- Calculates a stable content hash.

Qualification extraction uses document structure and recognized headings such as “minimum qualifications,” “required qualifications,” “basic qualifications,” “preferred qualifications,” and “nice to have.” It preserves bullet ordering.

Confidence is:

- `high` when both groups have explicit, unambiguous headings.
- `medium` when one group is explicit and the other is a defensible adjacent section.
- `low` when the document does not reliably distinguish the groups.

At low confidence, the full normalized description is retained and uncertain fields remain empty rather than being invented. This corpus is intended for future export to locally run language models, but no model analysis occurs in V1.

## 10. Matching and Classification

Location and technology stack do not affect V1 matching.

The default individual-contributor title families include:

- Software engineer and software developer.
- Web engineer and web developer.
- Frontend or front-end engineer/developer.
- Backend or back-end engineer/developer.
- Full-stack or full stack engineer/developer.
- Application developer and clearly equivalent application-development titles.

Seniority from junior through principal is included and stored as metadata. Default exclusions cover management-only, director/VP, internship, QA/test, data, machine learning, security, solutions/sales, and support titles unless a title still unambiguously denotes hands-on software development under an included family.

Matching stores reasons such as `title-family:software-engineer` and `excluded:engineering-manager` for dashboard transparency.

- A matching job at a `standard` company is an apply-now match.
- A matching job at a `goal` company is a goal job.
- New apply-now matches enter the immediate notification batch.
- New goal jobs appear in the daily digest only.

## 11. Scan and Ingestion Flows

### 11.1 Lightweight scan

1. Insert an idempotent `scan_run` for the local date and schedule slot.
2. Atomically lease eligible Vercel sources.
3. Fetch sources with bounded concurrency.
4. Validate adapter results.
5. In one transaction per source, upsert jobs and versions, update observations, and record the source scan.
6. On a complete successful source result, mark previously active but unobserved jobs inactive.
7. Add new standard-company matches to a scan-level immediate notification outbox record.
8. Send the immediate batch after persistence succeeds.

### 11.2 Browser scan

1. GitHub Actions starts the worker at the scheduled local time.
2. The worker creates a scan run and retrieves leased browser assignments through the protected endpoint.
3. It scrapes each source and posts its result independently.
4. The web app performs the same validation, transaction, versioning, and matching logic as a lightweight scan, accumulating newly matched standard jobs on the browser scan run.
5. The worker posts a completion summary; the web app atomically finalizes the run and creates one immediate notification batch from all accumulated matches.
6. If the worker crashes before completion, the next scheduled maintenance pass finalizes the stale run from successfully ingested source results, so those jobs are not silently omitted from immediate notification.

### 11.3 Digest

The digest uses the interval since the last successful digest. It includes late-arriving jobs in the next digest, so a delayed GitHub Actions run cannot lose a goal-job notification.

The digest is sent even when there are no new jobs. It contains:

- New standard-company matches.
- New goal-company jobs.
- Jobs that became inactive.
- Healthy, warning, failing, unsupported, policy-blocked, and cost-blocked source counts.
- Concise diagnostics and dashboard links for unhealthy sources.

## 12. Dashboard

### 12.1 Overview

- Last lightweight and browser scan outcomes.
- Last successful digest.
- New standard and goal job counts.
- Source health totals.
- Sources requiring attention.

### 12.2 Sources

The table shows company, URL, adapter, runtime, status, last attempt, last success, duration, jobs observed, and last match. The owner can add, edit, pause, archive, reclassify, and scan lightweight sources. Browser sources link to the GitHub Actions manual workflow.

### 12.3 Jobs

The jobs view supports text search and filters for company, company kind, active/inactive state, title family, seniority, and first-seen date. A detail view shows location, compensation, requirements, preferred qualifications, description, application URL, match reasons, observation dates, and version history.

### 12.4 Scan and notification history

Scan history exposes run and per-source outcomes with diagnostics. Notification history shows immediate batches and digests, delivery status, attempts, and Resend message IDs.

## 13. Email Behavior

An immediate email is created once per completed scan when one or more new standard-company matches exist. It contains a compact entry for every new match:

- Company and title.
- Detected seniority and source-provided location.
- Minimum and preferred qualifications.
- Compensation when present.
- Direct application URL.
- Dashboard detail URL.

The unique outbox key is derived from the scan and sorted new-job IDs. Retries therefore cannot create a second logical notification.

Goal jobs never trigger immediate email in V1. They appear in the digest.

The Resend free sender may email only the address associated with its Resend account unless the owner verifies a custom domain. Setup instructions make this constraint explicit.

## 14. Scheduling and Free-tier Budgets

### 14.1 Vercel

Vercel schedules in UTC. For each 6:00 AM, 5:00 PM, and 6:00 PM Denver event, `vercel.json` contains cron entries for both the daylight and standard-time UTC hour. The route evaluates `America/Denver` and no-ops unless the current local hour matches the logical slot. A unique `(task, local_date, slot)` database key prevents duplicate work.

Because Hobby invocation time is imprecise within the hour, “6:00 AM” means the 6:00–6:59 AM local window, and likewise for 5:00 PM and 6:00 PM.

The lightweight scan has a 240-second internal budget: adapter work and retries stop after 210 seconds, leaving a 30-second durable persistence, finalization, and outbox reserve. Its propagated abort signal cancels in-flight requests and response-body reads. Each authorized invocation owns an isolated database client; at the hard boundary the client is terminated so blocked PostgreSQL work rolls back and cannot commit after the response or be reused. Normal lightweight terminalization atomically commits the terminal run, owned-lease release, and deterministic immediate outbox. If cancellation rolls back that transaction, a later protected cron reconciles the still-running Vercel run after the four-minute runtime cutoff and any live five-minute lease has expired. Recovery uses only durable outcomes, releases owned leases, and stages the deterministic immediate outbox once. Individual network attempts default to 20 seconds, with no more than two total attempts for transient errors. Concurrency defaults to three, and source leases last five minutes.

### 14.2 GitHub Actions

The workflow uses GitHub's timezone-aware schedule with `America/Denver` at 6:00 AM and 5:00 PM, plus `workflow_dispatch`.

- Maximum scheduled worker duration: 20 minutes: 19 minutes of source work plus a one-minute completion reserve.
- Maximum per-source browser budget: 4 minutes including one retry: 210 seconds of browser work plus a 30-second protected-ingest and cleanup reserve.
- Durable browser assignment lease: 21 minutes, covering the complete worker budget plus the completion reserve; completion and stale finalization release owned leases.
- Maximum browser concurrency: two.

At two maximum-length scheduled runs daily, the browser workflow consumes no more than about 1,240 minutes in a 31-day month, leaving capacity within GitHub Free's 2,000 private-repository minutes for CI and manual runs.

A source that exceeds its per-source budget posts a replay-safe incomplete result with no invented jobs and a `time_budget_exceeded` diagnostic. Two consecutive per-source budget outcomes make it `cost_blocked` and exclude it from automatic scans until the owner manually re-enables it. Overall lightweight/browser run cutoffs are neutral and do not advance the source cost guard. The dashboard and digest explain that a cost-blocked source requires more browser time than V1 permits.

## 15. Reliability and Error Handling

Diagnostics use stable categories:

- `network_timeout`
- `rate_limited`
- `http_error`
- `markup_changed`
- `zero_result_anomaly`
- `pagination_incomplete`
- `browser_blocked`
- `captcha_detected`
- `policy_disallowed`
- `time_budget_exceeded`
- `payload_invalid`
- `ingestion_unauthorized`
- `qualification_parse_warning`
- `email_delivery_failed`
- `unexpected_error`

Rules:

- One failed scan sets a previously healthy source to `warning`.
- Two consecutive failed scans set it to `failing`.
- The next complete success restores `healthy` and resets the failure count.
- A zero-job result from a source that previously returned jobs is an incomplete failure unless the adapter supplies positive evidence that the empty board is valid.
- Failed or incomplete scans never deactivate jobs.
- Lightweight transient failures receive one bounded retry. Browser sources receive one retry within the per-source budget.
- Resend failures remain in the outbox with bounded exponential retry on later scheduled invocations.
- Per-source leases expire automatically so a crashed run cannot permanently lock a source. Protected cron recovery applies runtime-specific stale cutoffs (four minutes for Vercel and 20 minutes for browser), never finalizes a run with a live lease, and clears leases still owned by the terminal run. Normal browser completion also clears its owned leases.

## 16. Security and Responsible Access

- Google authentication requests only OpenID, email, and profile scopes.
- Only a verified Google identity matching `ADMIN_EMAIL` may access the dashboard.
- State-changing requests require authenticated same-origin sessions.
- Cron and scraper secrets are independent and rotatable.
- Browser result payloads have strict schemas and size limits.
- Source URLs must use HTTPS.
- Before every request and redirect, the resolved destination is checked against loopback, private, link-local, multicast, and cloud-metadata ranges. DNS rebinding is mitigated by validating each connection target.
- Scraped HTML is sanitized before persistence and escaped on output.
- Logs redact secrets, authorization headers, and full scraped descriptions.
- Browser automation uses low concurrency and only the two approved daily windows.
- Sources requiring authentication, CAPTCHA bypass, deliberate evasion, or automation forbidden by an explicit policy are marked `policy_blocked` or `unsupported`.

## 17. Testing and Verification

### Unit tests

- Title inclusion, exclusion, family, and seniority detection.
- URL canonicalization and SSRF denial cases.
- Qualification section splitting and confidence.
- Content hashing and normalization.
- Match classification and notification idempotency.
- Local-time schedule gates across daylight-saving transitions.

### Adapter contract tests

Every adapter is tested against checked-in sanitized fixtures for normal, empty, paginated, malformed, and changed-markup cases. Tests assert the common contract and completeness behavior. Normal CI does not depend on live company sites.

### Integration tests

- Drizzle migrations against an isolated Postgres service.
- Idempotent re-ingestion and concurrent ingestion.
- Safe job deactivation after complete scans only.
- Outbox retry and exactly-once logical notifications.
- Protected cron and scraper endpoints.

### End-to-end and rendering tests

- Playwright dashboard flows with test authentication.
- Browser adapter extraction against a local fixture server.
- Email HTML and plain-text rendering snapshots.
- Production builds for both apps.

A manual opt-in live smoke workflow may probe configured sources, but it writes to an isolated run and never sends notifications.

## 18. Self-hosting Setup

The README guides an owner through:

1. Creating a private repository from the public GitHub template.
2. Creating a Vercel project for `apps/web`.
3. Provisioning Neon through Vercel and applying migrations.
4. Creating Google web OAuth credentials with local and production callback URLs.
5. Creating a Resend API key and confirming the permitted recipient.
6. Creating independent cron and scraper ingestion secrets.
7. Adding Vercel environment variables.
8. Adding only `APP_URL` and `SCRAPER_INGEST_SECRET` to GitHub Actions secrets.
9. Seeding the verified starter companies and sources.
10. Running dry scans for both runtimes.
11. Confirming a test digest and Google-authenticated dashboard access.

Required Vercel configuration includes:

- `DATABASE_URL`
- `AUTH_SECRET`
- `AUTH_GOOGLE_ID`
- `AUTH_GOOGLE_SECRET`
- `ADMIN_EMAIL`
- `RESEND_API_KEY`
- `RESEND_FROM`
- `NOTIFICATION_EMAIL`
- `APP_URL`
- `CRON_SECRET`
- `SCRAPER_INGEST_SECRET`

GitHub Actions receives only:

- `APP_URL`
- `SCRAPER_INGEST_SECRET`

## 19. Acceptance Criteria

V1 is complete when:

1. The owner can authenticate with the allowlisted Google account and other accounts are denied.
2. The owner can add a company and HTTPS career URL and see adapter/runtime classification diagnostics.
3. Greenhouse, Lever, Ashby, static HTML, and Playwright adapters satisfy the shared contract.
4. Lightweight and browser scans run on the approved twice-daily schedule and can also be tested manually.
5. Repeated ingestion does not duplicate jobs, versions, or logical notifications.
6. Standard-company title matches generate one immediate batch per scan.
7. Goal-company title matches appear in the next successful digest and never generate immediate email.
8. Location and qualifications are visible but do not filter matches.
9. Minimum and preferred qualifications are stored separately when confidence permits; ambiguous content is retained without invented grouping.
10. Missing jobs become inactive only after a complete successful scan and remain historically queryable.
11. The dashboard accurately reports source health, scan timing, job history, and email delivery.
12. Unsupported, policy-blocked, and over-budget sources are visible in both the dashboard and digest.
13. The deployed personal instance stays within the documented Vercel, Neon, Resend, and GitHub free allowances under its configured execution caps.

## 20. Authoritative Service References

- [Greenhouse Job Board API](https://docs.greenhouse.io/job-board.html)
- [Lever Postings API](https://github.com/lever/postings-api)
- [Ashby Job Postings API](https://developers.ashbyhq.com/docs/public-job-posting-api)
- [Vercel cron usage and pricing](https://vercel.com/docs/cron-jobs/usage-and-pricing)
- [Vercel function limits](https://vercel.com/docs/functions/limitations)
- [GitHub Actions included usage](https://docs.github.com/en/billing/reference/product-usage-included)
- [GitHub scheduled workflow behavior](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows)
- [Neon pricing](https://neon.com/pricing)
- [Resend pricing](https://resend.com/pricing)
- [Google OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect)
- [Auth.js](https://authjs.org/)
