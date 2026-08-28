# Operations

Use the dashboard as the authoritative operational view. Jobs and history are durable; do not edit
PostgreSQL rows to clear an alert or re-enable a source.

## Source statuses

| Status           | Meaning                                                      | Operator action                                                                 |
| ---------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| `healthy`        | Latest trusted result completed successfully.                | None.                                                                           |
| `warning`        | One ordinary failure, or the first budget failure, occurred. | Inspect diagnostics; retry once after the cause is understood.                  |
| `failing`        | At least two consecutive ordinary failures occurred.         | Check the official URL, adapter classification, and source markup.              |
| `unsupported`    | Detection found no safe supported strategy.                  | Keep visible; apply a validated manual classification only when justified.      |
| `policy_blocked` | A site policy, denial, or CAPTCHA prevents automation.       | Do not bypass it. Pause the source or wait for an official supported path.      |
| `cost_blocked`   | Two consecutive source budget failures occurred.             | Reduce scope/selectors or leave disabled; do not raise caps past the $0 design. |
| `paused`         | The owner explicitly disabled monitoring.                    | Reset detection when ready to re-enable.                                        |

A successful trusted result restores `healthy` and clears failure counters. Partial, suspicious, or
failed scans never deactivate missing jobs. Only a complete successful scan may mark an unseen job
inactive, and inactive jobs remain in history.

## Diagnostic categories

All 15 wire-level categories are bounded and visible in source/scan history:

| Category                      | Meaning and first response                                                       |
| ----------------------------- | -------------------------------------------------------------------------------- |
| `network_timeout`             | A request exceeded its network deadline; inspect availability and retry once.    |
| `rate_limited`                | The source returned a rate limit; wait rather than increasing concurrency.       |
| `http_error`                  | The source returned a non-success HTTP status; check the official endpoint.      |
| `markup_changed`              | Expected ATS/static structure was not found; re-detect or update selectors.      |
| `zero_result_anomaly`         | An unexpected empty result was not trusted; existing jobs stay active.           |
| `pagination_incomplete`       | Not every page was retrieved; the result cannot deactivate jobs.                 |
| `browser_blocked`             | Automated browser access was denied; do not attempt to evade controls.           |
| `captcha_detected`            | Human verification is required; automation remains blocked.                      |
| `policy_disallowed`           | URL/network/site policy rejected the request; do not override the policy.        |
| `time_budget_exceeded`        | A bounded source or run deadline expired; inspect scope before retrying.         |
| `payload_invalid`             | Adapter or protected-ingest data failed the shared schema.                       |
| `ingestion_unauthorized`      | Browser-to-web authentication failed; rotate/synchronize the ingestion secret.   |
| `qualification_parse_warning` | Qualification grouping was ambiguous; review the retained description.           |
| `email_delivery_failed`       | Resend delivery failed; inspect notification attempts and provider status.       |
| `unexpected_error`            | A sanitized unclassified failure occurred; correlate scan time and service logs. |

Diagnostics intentionally do not include response bodies, headers, credentials, or stack traces.

## Manual scans and live smoke

- **Scan now** exists only for active lightweight (`vercel`) sources in healthy/warning/failing
  states. It runs only that source with the same 240-second total budget as scheduled scanning:
  210 seconds for adapter work and retries, followed by a 30-second durable
  persistence/finalization/outbox reserve. A normally terminal run finalizes and drains its
  immediate batch. If database work is still blocked at the hard boundary, the request connection
  is terminated and uncommitted work rolls back; protected cron recovery later terminalizes the
  running Vercel run without extending the request.
- For a browser source, dispatch **Browser job-board scan** with its source UUID. The worker receives
  only the bounded assignment needed to scrape it and posts through bearer-protected APIs.
- Use **Read-only live source smoke** to probe one public HTTPS URL without database or email
  credentials. Its output is sanitized aggregate JSON. It is not a source onboarding shortcut.

Never put a target-site username, password, token, cookie, or credential-bearing URL into any source
or workflow input.

## Retry and recovery behavior

- A retryable lightweight adapter failure gets one retry (two total attempts) with bounded jitter.
  Policy/CAPTCHA and budget categories are not retried as ordinary transient failures. The
  lightweight work cutoff aborts in-flight ATS/static requests and response-body reads; no retry may
  start after it. Sources not started or interrupted by this global cutoff receive a durable neutral
  outcome, so the shared run limit cannot make a source `cost_blocked`.
- Scheduled lightweight scans use a 240-second total budget: 210 seconds for adapter work and a
  30-second durable tail for source failure persistence, lease release, scan finalization, immediate
  batch creation, and outbox processing. Concurrency is at most three, each network attempt remains
  capped at 20 seconds, and source leases are five minutes. Vercel's function ceiling remains 300
  seconds. Each authorized scan invocation owns an isolated database client. At 240 seconds that
  client is force-closed, cancelling blocked PostgreSQL work and rolling back its transaction; it is
  never cached or reused. Work committed before cancellation remains authoritative. A still-running
  Vercel run is intentionally reconciled by a later protected cron pass after the four-minute run
  cutoff and any live five-minute lease has expired. Recovery derives counts and matches from only
  durable outcomes, releases owned leases, and stages the deterministic immediate outbox once.
  Normal lightweight terminalization performs the terminal run update, owned-lease release, and
  immediate-outbox insert in one transaction, so cancellation cannot strand a terminal run between
  those writes.
- Browser sources use a four-minute total budget: 210 seconds for browser work/retry and a 30-second
  protected-ingest/cleanup tail. If source work expires, the worker posts one replay-safe incomplete
  result with zero invented jobs and `time_budget_exceeded`; an API failure is recorded in the final
  worker summary and is not retried without a new run.
- A browser run uses 19 minutes for source work inside its 20-minute worker budget, reserving the
  final minute for completion. All assignments receive a 21-minute durable lease, covering the
  complete 20-minute run plus the completion reserve. Normal completion and stale finalization clear
  leases still owned by the run; after expiry, old ingestion is rejected and the source is
  reclaimable. The GitHub job has a 30-minute outer cap for checkout, install, worker execution, and
  cleanup.
- Two consecutive adapter/source `time_budget_exceeded` outcomes make that source `cost_blocked`
  and therefore ineligible for automatic leasing; the independent `active` flag is not rewritten.
  Overall lightweight/browser run cutoffs are neutral and do not advance this counter. Re-enable
  only through the documented reset/override flow; do not raise the caps past the $0 design.
- Each protected cron first reconciles stale Vercel and browser runs from durable source outcomes.
  The runtime-specific fence is four minutes for Vercel and 20 minutes for browser runs, and a run
  with any live source lease is not finalized. Recovery releases owned leases and stages any
  legitimate immediate batch exactly once.
- Notification delivery uses a durable, immutable message snapshot and idempotency key. Failures are
  retried after 5 minutes, 30 minutes, 2 hours, and 12 hours. The fifth failed attempt is terminal and
  remains visible; investigate before manually changing any external condition.
- Repeating scan completion, digest delivery, or outbox processing does not create a second logical
  notification.

## Schedules and daylight saving time

Vercel registers paired UTC entries because Hobby cron syntax is UTC and has hourly precision. Only
the invocation whose actual server time falls in the intended America/Denver hour does work; the
other returns `outside_local_slot`. The `offset` query is only a unique registration suffix and is
never trusted for scheduling.

| Task                     | MDT entry    | MST entry    | Denver gate |
| ------------------------ | ------------ | ------------ | ----------- |
| Morning lightweight scan | `0 12 * * *` | `0 13 * * *` | 06:00–06:59 |
| Evening lightweight scan | `0 23 * * *` | `0 0 * * *`  | 17:00–17:59 |
| Daily digest             | `0 0 * * *`  | `0 1 * * *`  | 18:00–18:59 |

The GitHub browser workflow uses timezone-aware 06:00 and 17:00 America/Denver schedules. Both
runtimes derive durable local-date keys server-side, so duplicate invocations cannot create a second
scheduled run. Around a DST change, verify one completed run for each intended local slot; do not
manually compensate by editing cron paths.

## GitHub minute budget

The browser worker's scheduled budget is:

```text
20 minutes × 2 daily runs × 31 days = 1,240 minutes/month
2,000 included private-repository minutes − 1,240 = 760 minutes remaining
```

The remaining 760 minutes cover checkout/install overhead, release CI, and manual dispatches. The
30-minute job timeout is a failure envelope, not a target. Set the Actions spending budget to $0 with
stop-usage behavior and review usage at least weekly. If the reserve trends toward zero, disable
manual scans or schedules; do not allow paid overage. Public standard runners are free, but the
intended repository is private.

## Re-enable a source

1. Open source detail and read the latest classification and scan diagnostics.
2. Confirm the official URL still belongs to the company and that automation is permitted.
3. For `paused`, `warning`, `failing`, `policy_blocked`, or `cost_blocked`, choose **Reset to detected
   values**. A supported fresh detection restores the source to active/healthy; an unsupported
   detection keeps it inactive/unsupported.
4. For a truly supported source that remains `unsupported`, apply the narrowest validated adapter
   override. Do not use an override to bypass policy/CAPTCHA evidence.
5. Run one manual scan, verify its completeness/diagnostics and job count, then let schedules resume.

Archive only when the source should leave active views permanently. Archive preserves jobs, versions,
events, scans, and notification history.

## Secret rotation

Rotate one boundary at a time from a trusted operator session and never paste secrets into logs or
workflow inputs.

- `AUTH_SECRET`: replace in Vercel and redeploy; expect all sessions to be invalidated.
- Google client secret: rotate in Google, replace `AUTH_GOOGLE_SECRET`, redeploy, and test the owner
  and denied account.
- `CRON_SECRET`: replace in Vercel and redeploy; verify an authorized cron and a uniform unauthorized
  response. Vercel remains the only caller.
- `SCRAPER_INGEST_SECRET`: update Vercel and the identically named GitHub secret in one maintenance
  window, redeploy, then dispatch one browser source. A short browser outage is safer than retaining
  an old shared secret.
- `RESEND_API_KEY`: replace in Vercel, redeploy, and verify one digest. Existing materialized retries
  preserve message bytes but use the current sender credential.
- `DATABASE_URL`: rotate the Neon credential, update Vercel and the trusted operator environment,
  redeploy, and verify read/write health. Never add it to GitHub.

## Migration and rollback policy

Database migrations are append-only and must remain byte-for-byte immutable after release. Before a
production migration, create a Neon branch/backup and export critical data. Run `pnpm db:migrate`
once from a trusted shell, then deploy the matching application commit.

There is no destructive automatic down-migration. If release verification fails:

1. Stop schedules and writes.
2. Preserve the failing database for diagnosis.
3. Prefer an additive forward-fix migration.
4. If service restoration requires rollback, restore/rewind the Neon branch to the pre-migration
   point and deploy the application commit that matches it.

Never edit an applied SQL migration, drop history tables, or run a blanket truncate in production.

## Read-only normalized export for local-model analysis

Use a dedicated database role with `SELECT` only. The following command additionally forces the
session to read-only and exports normalized text/history without credentials or raw response data:

```bash
PGOPTIONS='-c default_transaction_read_only=on' \
  psql "$DATABASE_URL" --set=ON_ERROR_STOP=on \
  --command='COPY (
    SELECT
      c.name AS company,
      c.kind AS company_kind,
      s.name AS source,
      j.title,
      j.title_family,
      j.seniority,
      j.match_category,
      j.locations,
      j.remote_status,
      j.description_text,
      j.minimum_requirements,
      j.preferred_qualifications,
      j.qualification_confidence,
      j.active,
      j.first_seen_at,
      j.last_seen_at,
      j.inactive_at
    FROM jobs j
    JOIN companies c ON c.id = j.company_id
    JOIN sources s ON s.id = j.source_id
    ORDER BY c.name, j.title, j.id
  ) TO STDOUT WITH CSV HEADER' > normalized-jobs.csv
```

Keep the export local, review it before model ingestion, and delete it when the analysis is complete.
It may contain copyrighted job text even though it contains no application secrets.

## Routine checks

- Daily: confirm the digest arrived and source-health totals are plausible.
- Digest health counts every nonarchived source, including inactive unsupported/policy/cost-blocked
  sources; archived sources are intentionally absent.
- Weekly: inspect failing/policy/cost-blocked sources, terminal notifications, GitHub minutes, Neon
  storage/compute, Resend sends, and Vercel usage.
- After dependency or platform changes: run the complete serial test/build/E2E gate and one read-only
  smoke for each runtime.
- After official career URL changes: update only verified official source URLs. Retain Domo's
  canonical URL even while automation receives its WAF CAPTCHA; keep Meta absent.
