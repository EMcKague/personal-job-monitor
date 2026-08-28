# Personal Job Monitor

Personal Job Monitor is a private, self-hosted operations dashboard for watching selected company
career sites. It normalizes matching software jobs into PostgreSQL, preserves content and activity
history, sends one immediate batch for new standard-company matches, and includes goal-company jobs
only in the daily digest.

The deployment is deliberately bounded for a $0 personal instance. It uses Vercel Hobby with Fluid
Compute, Neon Free, Resend Free, and GitHub Free for a private repository. Free tiers and product
limits can change; the operator must keep billing budgets at $0/stop usage and monitor consumption.

## Architecture

```mermaid
flowchart LR
  Owner["Allowlisted Google account"] --> Web["Next.js dashboard on Vercel"]
  Cron["Six paired Vercel cron entries"] --> Gate["Denver-local time gates"]
  Gate --> Web
  Web --> ATS["Greenhouse / Lever / Ashby / static HTML"]
  Browser["GitHub Actions Playwright worker"] --> API["Bearer-protected scraper API"]
  API --> Web
  Web --> DB["Neon PostgreSQL"]
  Web --> Mail["Resend"]
```

The lightweight scanner uses 210 seconds for adapter work plus a 30-second durable tail inside a
300-second Vercel function ceiling. Fluid Compute is required: the non-Fluid Hobby maximum can be
only 60 seconds. At the 240-second hard boundary, the request-scoped database client is terminated
so uncommitted work rolls back. Normal terminalization commits the run, owned-lease release, and
deterministic immediate outbox atomically; the next protected cron pass reconciles any still-running
Vercel run after its runtime cutoff and live leases expire. Browser work uses 19 minutes plus a
one-minute completion reserve inside its 20-minute worker budget, with four minutes per source (210
seconds work plus a 30-second ingest tail), a 21-minute durable assignment lease, and a 30-minute
GitHub job safety cap.

## Local quick start

Requirements: Node.js 22, pnpm 9.12.0, Docker, and Chromium for browser tests.

```bash
corepack enable
corepack prepare pnpm@9.12.0 --activate
pnpm install --frozen-lockfile
docker compose -f docker-compose.test.yml up -d --wait
cp .env.example apps/web/.env.local
```

Edit `apps/web/.env.local`: use
`postgresql://postgres:postgres@localhost:55432/job_monitor` for `DATABASE_URL`, set the eleven
documented variables, and register the local Google callback before signing in. Load that trusted
file for database commands, then start the dashboard:

```bash
set -a
source apps/web/.env.local
set +a
pnpm db:migrate
pnpm --filter @job-monitor/web dev
```

`pnpm db:seed` is optional and contacts the ten official starter URLs to classify them; tests never
make those requests. Stop the local database with
`docker compose -f docker-compose.test.yml down`.

## Verification

With the test database running:

```bash
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:55432/job_monitor pnpm test:serial
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:55432/job_monitor pnpm test:e2e
pnpm format:check
pnpm lint
pnpm typecheck
pnpm build
```

The E2E suite uses real migrations and PostgreSQL, a loopback fixture board, controlled time, test
authentication, and a local fake mailbox. It cannot call a real company board or sender.

## $0 operating envelope

- Vercel registers six once-daily cron entries, below the current Hobby allowance of 100 cron jobs.
  Hobby cron timing has hourly precision, which the Denver-hour gates tolerate. See
  [Vercel cron usage and pricing](https://vercel.com/docs/cron-jobs/usage-and-pricing) and
  [function duration](https://vercel.com/docs/functions/configuring-functions/duration).
- The scheduled browser worker budget is `20 minutes × 2 runs/day × 31 days = 1,240 minutes/month`.
  That leaves 760 of GitHub Free's included 2,000 private-repository minutes for setup, CI, and
  manual runs. The 30-minute workflow timeout is an outer failure cap, not the planned worker
  runtime. Public standard runners are free, but this project is designed for a private personal
  repository. See [included usage](https://docs.github.com/en/billing/reference/product-usage-included)
  and [Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions).
- Neon Free currently includes 100 CU-hours per project and 0.5 GB of storage; idle compute scales
  to zero. See [Neon pricing](https://neon.com/pricing).
- Resend Free currently includes 3,000 emails/month with a 100-email daily limit. See
  [Resend pricing](https://resend.com/pricing).

These are operating targets, not a guarantee against changed vendor terms or excessive manual use.
Set the GitHub Actions spending budget to $0 with stop-usage behavior and keep every vendor's paid
upgrade disabled unless you intentionally change the project constraint.

## Guides and design

- [Self-hosting](docs/self-hosting.md)
- [Operations](docs/operations.md)
- [Approved design](docs/superpowers/specs/2026-08-26-personal-job-monitor-design.md)
- [Implementation plan](docs/superpowers/plans/2026-08-26-personal-job-monitor.md)
