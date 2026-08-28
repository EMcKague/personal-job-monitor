# Self-hosting

This guide deploys one private personal instance. Keep the repository private, use only the
allowlisted owner account, and keep all billing budgets at $0/stop usage.

## 1. Create the private repository

Create a **private** repository from this template, clone it, and leave GitHub Actions disabled until
the secrets and spending budget below are configured. Protect the default branch and require the
`Release verification` workflow before merging.

Install Node.js 22 and activate the pinned package manager:

```bash
corepack enable
corepack prepare pnpm@9.12.0 --activate
pnpm install --frozen-lockfile
```

CI intentionally caches pnpm packages only. It follows current
[Playwright CI guidance](https://playwright.dev/docs/ci) by running
`playwright install --with-deps chromium`; it does not cache browser binaries. See also the
[Playwright browser guide](https://playwright.dev/docs/browsers).

## 2. Create Neon and connect Vercel

Create a Neon Free project in the deployment region you want. Install the
[Neon Vercel integration](https://vercel.com/marketplace/neon) for the Vercel project. Verify the
integration's pooled PostgreSQL connection is exposed or explicitly mapped to the exact variable
name `DATABASE_URL`; do not assume an integration-specific variable name is consumed by the app.

Keep database access out of GitHub Actions secrets. The release CI service uses its own disposable
PostgreSQL 17 container, and the browser worker reaches the database only through protected web APIs.

## 3. Configure Google web OAuth

Create a Google OAuth 2.0 client of type **Web application**. The relevant flow is documented in
[Google's OAuth 2.0 web-server guide](https://developers.google.com/identity/protocols/oauth2/web-server).

Add these exact redirect URIs:

```text
http://localhost:3000/api/auth/callback/google
https://YOUR_DEPLOYMENT_DOMAIN/api/auth/callback/google
```

Replace `YOUR_DEPLOYMENT_DOMAIN` with the production hostname, without a trailing slash. Add the
matching origins (`http://localhost:3000` and `https://YOUR_DEPLOYMENT_DOMAIN`) if the Google console
requests authorized JavaScript origins. Put the client ID in `AUTH_GOOGLE_ID`, the client secret in
`AUTH_GOOGLE_SECRET`, and the one permitted Google address in `ADMIN_EMAIL`.

The application checks the verified Google profile email against `ADMIN_EMAIL`. It is not a
multi-user authorization system.

## 4. Create the Auth.js secret

Generate 32 cryptographically random bytes:

```bash
openssl rand -base64 32
```

Store the complete output as `AUTH_SECRET`. Never reuse `CRON_SECRET` or
`SCRAPER_INGEST_SECRET` for this value.

## 5. Configure Resend

Create a Resend account and API key. The default `onboarding@resend.dev` sender can deliver only to
the account owner's test address; Resend documents that
[test-recipient restriction](https://resend.com/docs/knowledge-base/403-error-resend-dev-domain).
For normal delivery, [verify a sending domain](https://resend.com/docs/dashboard/domains/introduction)
and set `RESEND_FROM` to an address on it.

Set `NOTIFICATION_EMAIL` to the owner's delivery address. The fake sender used by Playwright is
available only under a server-process E2E mode that fails closed in production; it is not a runtime
email option.

## 6. Set every application variable

Copy `.env.example` to `apps/web/.env.local` for local development and set every variable below in
the Vercel project's Production environment. Preview deployments should use isolated test resources
or remain disabled.

| Variable                | Purpose                                                               |
| ----------------------- | --------------------------------------------------------------------- |
| `DATABASE_URL`          | Neon pooled PostgreSQL connection string, using this exact name.      |
| `AUTH_SECRET`           | 32-byte Auth.js signing secret.                                       |
| `AUTH_GOOGLE_ID`        | Google web OAuth client ID.                                           |
| `AUTH_GOOGLE_SECRET`    | Google web OAuth client secret.                                       |
| `ADMIN_EMAIL`           | Single allowlisted, verified Google account.                          |
| `RESEND_API_KEY`        | Resend API key used only by the web runtime.                          |
| `RESEND_FROM`           | Verified sender, for example `Job Watch <jobs@example.com>`.          |
| `NOTIFICATION_EMAIL`    | Recipient for immediate batches and daily digests.                    |
| `APP_URL`               | Canonical production HTTPS origin with no path.                       |
| `CRON_SECRET`           | At least 32 characters; Vercel supplies it as the cron bearer token.  |
| `SCRAPER_INGEST_SECRET` | At least 32 characters; shared only by Vercel and the browser worker. |

The web parser requires `APP_URL` to use HTTPS. Do not put any test-only `JOB_MONITOR_E2E_*`
variables in Vercel.

In GitHub, add **only** these Actions secrets:

| GitHub secret           | Value                                           |
| ----------------------- | ----------------------------------------------- |
| `APP_URL`               | Same production HTTPS origin.                   |
| `SCRAPER_INGEST_SECRET` | Same protected ingestion bearer used by Vercel. |

Do not add `DATABASE_URL`, `RESEND_API_KEY`, Google secrets, `AUTH_SECRET`, or `CRON_SECRET` to
GitHub. The browser workflow is intentionally limited to the two secrets above.

## 7. Import the Vercel project

Import the repository into Vercel as a Next.js monorepo project with `apps/web` as the project root.
Keep Fluid Compute enabled. `apps/web/vercel.json` configures a 300-second ceiling for the lightweight
route around its 240-second internal budget. That internal budget reserves 210 seconds for adapter
work/retries and 30 seconds for durable failure persistence, source-lease release, run finalization,
immediate-batch creation, and outbox processing. Lightweight source leases last five minutes. The
work cutoff propagates cancellation through ATS/static network requests and response bodies, so a
hanging source cannot consume the tail. Each authorized lightweight invocation uses an isolated
database client; the 240-second boundary force-closes it so blocked PostgreSQL work rolls back and
the client cannot be reused. A later protected cron reconciles any still-running Vercel run after
the four-minute cutoff and live five-minute leases expire, releases leases, and stages the
idempotent immediate outbox from durable outcomes. Normal terminalization commits the terminal run,
owned-lease release, and immediate outbox in one transaction. The non-Fluid Hobby maximum can be 60
seconds and is not sufficient. See [Vercel function duration](https://vercel.com/docs/functions/configuring-functions/duration).

The same file registers six once-daily cron paths. Vercel sends `CRON_SECRET` as an Authorization
bearer token; the handlers reject authorization before constructing database, adapter, or sender
state. See [Vercel cron authorization](https://vercel.com/docs/cron-jobs/manage-cron-jobs).

## 8. Migrate and seed

Run migrations from a trusted operator shell, never a pull-request workflow. Export the Production
variables into that shell, then run:

```bash
pnpm db:migrate
pnpm db:seed
```

The seed is deterministic, idempotent, and safe under concurrent invocations. It classifies the ten
official starter URLs using the production URL and detection boundaries. It never seeds Meta. A
single failure does not stop later sources. Domo's canonical official URL currently presents an AWS
WAF CAPTCHA to automation; keep its exact official URL, `https://www.domo.com/company/careers`, and
allow it to remain durably `unsupported` with diagnostics rather than substituting an unofficial
URL.

Rerun `pnpm db:seed` once and confirm the database still contains ten non-archived identities with no
duplicates: nine active sources plus Domo durably `unsupported`/inactive. Seed output contains
company/kind/adapter summaries only, never fetched content or raw error internals.

## 9. Perform read-only runtime dry-runs

Use the manual **Read-only live source smoke** workflow before enabling scheduled work. It accepts
one public HTTPS source URL, reuses production URL validation and socket pinning, and is bounded by
the ten-minute GitHub job hard cap. Detection and lightweight adapter work do not have a separate
whole-process internal timeout; the browser adapter retains its 240-second per-source deadline. The
workflow writes no records and sends no email. Its sole JSON output is limited to adapter/runtime,
completion state, job count, and diagnostic category names.

Run it once with a supported ATS/static source to exercise the lightweight adapter path and once
with a browser-detected source to exercise Playwright. Do not use a URL containing credentials. A
non-complete result deliberately exits nonzero so the workflow is conspicuous.

Then perform functional checks:

1. Open a Vercel-runtime source in the dashboard and choose **Scan now**. Confirm scan history,
   normalized jobs, and (for a new standard match) one immediate notification.
2. Open a GitHub-Actions source and use its browser workflow link, or dispatch **Browser job-board
   scan** with that source UUID. Confirm the protected completion and history record.

These functional checks write expected application records; the live smoke checks do not.

## 10. Verify digest and access denial

At 18:00–18:59 America/Denver, invoke the digest cron from Vercel or from a trusted shell:

```bash
curl --fail-with-body --silent --show-error \
  --header "Authorization: Bearer $CRON_SECRET" \
  "$APP_URL/api/cron/digest?slot=daily-digest&offset=manual-check"
```

Outside the Denver digest hour, a successful response reports `outside_local_slot` and performs no
digest work. During the window, confirm notification history shows a delivered digest. Even an empty
digest must say **No new jobs** and include **Source health**.

Finally, sign out and try a different Google account. Confirm it cannot load dashboard pages. Also
attempt one source mutation after the denied sign-in and confirm no source changes. Automated tests
cover the allowlist predicate and independent action authorization; this real-account check verifies
the deployed Google configuration.

## 11. Enable schedules and the $0 guardrail

Enable Vercel crons and GitHub Actions only after the checks pass. Vercel Hobby timing has hourly
precision, so the server trusts the Denver-local hour, not the `offset` query. Six once-daily entries
fit the current 100-job Hobby allowance. See
[Vercel cron usage and pricing](https://vercel.com/docs/cron-jobs/usage-and-pricing).

For the intended private GitHub repository, the browser worker budget is
`20 × 2 × 31 = 1,240` minutes/month, leaving 760 of the included 2,000 minutes for setup, CI, and
manual runs. Within each worker run, source work stops at 19 minutes and the final minute is reserved
for completion. Each source receives 210 seconds of browser work inside a four-minute total source
budget, leaving 30 seconds to post its result and clean up. Every assignment has a 21-minute durable
lease (the complete worker budget plus its one-minute completion reserve); completion and stale
finalization release owned leases. A repeated per-source `time_budget_exceeded` result advances the
cost guard and the second consecutive occurrence makes the source `cost_blocked`, which makes it
ineligible for automatic leasing without rewriting the independent `active` flag; the overall
worker cutoff is neutral. Configure the Actions spending budget to **$0** and select stop-usage
behavior, then monitor the remaining allowance. Public standard runners are free, but public
visibility is not the intended personal deployment. Use
[GitHub included usage](https://docs.github.com/en/billing/reference/product-usage-included),
[Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions),
[workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax),
and [secure-use guidance](https://docs.github.com/en/actions/reference/security/secure-use) as the
current authority.

Neon Free currently advertises 100 CU-hours/project and 0.5 GB/project with scale-to-zero; verify at
[Neon pricing](https://neon.com/pricing). Resend Free currently advertises 3,000 emails/month and
100/day; verify at [Resend pricing](https://resend.com/pricing). Keep paid upgrades disabled and
review all four services after vendor pricing changes.
