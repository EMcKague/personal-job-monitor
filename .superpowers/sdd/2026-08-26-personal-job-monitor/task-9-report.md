# Task 9 report — bounded lightweight scan orchestration

Commit: `3f9e4bab3110d00848cd57c07e1e24a24dca93ea` (`feat: orchestrate bounded lightweight scans`).

## Scope

- Added the minimal `@job-monitor/web` Next 16 package and monorepo-root output tracing.
- Added an explicit adapter registry, pure source-health transitions, framework-independent lightweight scan orchestration, and deterministic stale-browser-run finalization.
- Added no authentication, route, notification sender, page UI, production secret, network call, schema change, or migration.
- A tracked empty `src/pages` directory is the smallest Next package entrypoint that lets `next build` validate the package without adding a V1 route or UI ahead of later tasks.

## TDD evidence

Health tests were written before the health module existed:

```text
pnpm vitest run apps/web/src/server/services/source-health.test.ts
FAIL: Cannot find module './source-health'
Test Files 1 failed (1)
```

The initial orchestration and registry tests were written before either production module existed:

```text
pnpm vitest run apps/web/src/server/services/run-lightweight-scan.test.ts
FAIL: Cannot find module '../adapter-registry'
Test Files 1 failed (1)
```

Stale-run tests were written before the finalizer existed:

```text
pnpm vitest run apps/web/src/server/services/finalize-stale-runs.test.ts
FAIL: Cannot find module './finalize-stale-runs'
Test Files 1 failed (1)
```

Focused regressions subsequently failed for the intended reasons before their production repairs:

- a contradictory `complete: true` policy result was counted as success and passed complete semantics into ingestion;
- an ingestion failure discarded the validated observed job count;
- the finalizer did not explicitly pass the `partial` terminal status;
- thrown policy/CAPTCHA/access/budget errors received a prohibited retry;
- a failed retry discarded useful partial jobs from the first attempt.

The final focused GREEN is:

```text
pnpm vitest run apps/web/src/server/services
Test Files 3 passed (3)
Tests 39 passed (39)
```

Tests use injected in-memory ports, clock, sleep, random source, and ID source. They make no network calls.

## Scan input and ports contract

`RunLightweightScanInput` is discriminated:

- scheduled runs accept only `morning-scan` or `evening-scan`, derive the idempotency key/local date through the Denver `scheduleKey` helper, and skip before leasing when that key already exists;
- manual runs accept only `manual` and use a fresh injected ID, so they never consume a scheduled key;
- `requestedSourceId` is passed into the atomic lease port, whose documented contract requires filtering inside the lease query.

The repository boundary exposes run creation/completion, requested-source-aware leasing, `lastAttemptedAt`, schema-validated ingestion, terminal source-scan persistence, health persistence, and owner-fenced lease release. The registry contains only explicitly registered adapters and rejects duplicates; a missing adapter fails closed.

## Deadline, retry, and lease behavior

- Caller values must be positive; concurrency is capped at 3 and deadline at 240,000 ms.
- Every queued callback reads the injected clock before work, so no adapter starts at or after the deadline.
- Every leased source attempts a terminal source-scan record, health transition, and owner-fenced release, including deadline-not-started, adapter, payload, ingestion, and recoverable persistence failures.
- `lastAttemptedAt` is awaited before the first adapter invocation.
- Transient/retryable work receives at most two total attempts with injected 250–750 ms jitter, clipped to the remaining deadline and followed by a new deadline check.
- Policy, CAPTCHA, access-blocked, and time-budget outcomes never retry, whether returned or thrown.
- If a retry fails, useful schema-valid partial jobs from the first attempt are still ingested with `complete: false`.
- Every result is schema-validated before ingestion. Partial and policy/budget results cannot deactivate jobs and never update `lastSucceededAt`/`lastJobCount`; only a complete successful ingestion does.
- Apply-now and goal IDs are deduplicated in run-local sets only. The service creates no email/outbox side effect.
- Run completion records `complete`, `partial`, or `failed` with matching source counts and accumulated IDs.

## Health transitions

The pure transition corpus covers healthy → warning, warning → failing, complete-success reset, two budget failures → cost-blocked, immediate policy blocking, and paused-state preservation.

## Stale browser finalization

The finalizer accepts deterministic candidates and considers only `running` GitHub Actions runs whose workflow deadline and aggregate lease expiry are both expired. The persistence port atomically performs `running -> partial`; only the winner receives and releases the accumulated apply-now IDs for Task 10. Tests prove repeated maintenance calls release one batch exactly once and skip live, already-terminal, and Vercel runs.

## Verification

```text
pnpm install --offline --frozen-lockfile
Already up to date

pnpm vitest run apps/web/src/server/services packages/adapters packages/core packages/config
Test Files 16 passed (16)
Tests 157 passed (157)

TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/job_monitor \
  pnpm vitest run packages/db --no-file-parallelism
Test Files 3 passed (3)
Tests 71 passed (71)

pnpm build
pnpm typecheck
pnpm lint
all exited 0

pnpm prettier --check apps/web
All matched files use Prettier code style!

git diff --check
exit 0

pnpm --filter @job-monitor/db db:generate --name task9_final_drift
No schema changes, nothing to migrate

git diff --exit-code 8d5355f -- packages/db/drizzle packages/db/src/schema.ts
exit 0
```

The final isolated PostgreSQL 15 cluster at `/tmp/job-monitor-task9-final.VQGvdJ` was stopped; `pg_isready` returned `127.0.0.1:55432 - no response`. PostgreSQL 17 remains the checked-in Compose/CI target.

## Self-review and concerns

- The services deliberately expose persistence ports rather than coupling the framework-independent scheduler to Drizzle. Task 11 can compose the existing repositories and ingestion transaction behind these contracts.
- Exact-once stale finalization depends on the documented atomic compare-and-transition port; the pure service does not pretend an in-memory precheck is a database fence.
- Source-scan and health persistence are attempted independently so one recoverable write failure does not suppress the other or lease release.
- The generated lockfile adds only the web importer and transitive runtime packages. Its existing repository-wide Prettier drift was not mechanically rewritten; scoped app formatting and `git diff --check` are clean.

---

# Task 9 fix round 1 — atomic scan outcomes and durable stale release

Commit: pending (`fix: persist scan outcomes atomically`).

## Findings addressed

All eight Important findings and the diagnostic-normalization Minor were addressed:

- lightweight production composition now retains each leased `SourceWithCompany` and calls a composable ingestion primitive that creates the `source_scan` and ingests jobs, versions, and events in one database transaction;
- transactional ingestion rollback is followed by a separate terminal failed `source_scan` attempt, with health persistence and owner-fenced lease release still attempted;
- `requestedSourceId` is part of the real `LeaseSourcesInput` and `FOR UPDATE SKIP LOCKED` query, requested scans cap at one row, and lightweight scans always pass the personal-instance lease cap of 100;
- only an otherwise complete result with jobs, or an explicitly confirmed empty result, is trusted; every scrape diagnostic except `qualification_parse_warning` breaks trust and is coerced to incomplete semantics before ingestion;
- the most useful schema-valid partial (deterministically, at minimum by larger observed job count) survives thrown, invalid, incomplete, and nonretryable second outcomes, while a later trusted complete result wins;
- the injected clock is checked immediately before every actual adapter call, including after `lastAttemptedAt` and retry sleep;
- failures after run creation best-effort transition the durable run to failed before the original error is propagated, and an expired duplicate scheduled invocation is not left running;
- stale browser finalization is a single status-fenced database transaction that rechecks the 20-minute durable workflow deadline and active leases, marks the run partial, gathers sorted discovered apply-now IDs, and stages a deterministic immediate outbox;
- queue/global-deadline misses use a neutral source-health transition and cannot accumulate budget failures, while adapter-reported source budgets still do;
- policy, CAPTCHA/access, and time-budget diagnostics are normalized to `retryable: false` for both returned and thrown outcomes.

## RED/GREEN evidence

The fix tests were added first. The focused web RED exposed 26 expected failures across the old contracts and behavior, including missing bounded lease input, non-atomic ingestion shape, stale finalizer/outbox contract, trust coercion, retry preservation, deadline rechecks, run terminalization, and neutral health. Database RED tests failed before the requested-source query, composable transaction, and stale-run database primitives existed.

After implementation:

```text
pnpm vitest run apps/web/src/server/services --no-file-parallelism
Test Files 3 passed (3)
Tests 55 passed (55)

TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/job_monitor \
  pnpm vitest run packages/db --no-file-parallelism
Test Files 3 passed (3)
Tests 77 passed (77)

pnpm vitest run apps/web/src/server/services packages/adapters packages/core packages/config
Test Files 16 passed (16)
Tests 173 passed (173)
```

All orchestration tests use injected fake ports, clock, sleep, random source, and ID source with no network. Database integration uses two real PostgreSQL connections where concurrency matters.

## Production database composition

`createDatabaseScanPorts` is the production bridge from the framework-independent service to repositories. Its scan/source map is keyed by run and source, so ingestion receives the required company classification context without widening the adapter-facing `SourceConfig`. Its ingestion port calls `ingestScrapeResultWithSourceScan`, whose inner transaction inserts the source scan and supplies its persisted ID to every new job version/event. The existing `ingestScrapeResult` API reuses the same transaction body, preserving Task 6 callers.

The PostgreSQL integration proves the persisted source-scan ID satisfies job-version/event foreign keys. A deliberate numeric persistence failure after earlier writes proves that the source scan, job, version, and event roll back together; a separate terminal failure scan can then be inserted.

Requested-source integration proves the unrelated source remains unleased. A two-connection race proves only one caller receives the requested row and the losing caller receives no substitute row.

## Trust, retry, deadline, and lease evidence

- `complete: true` with an unconfirmed empty set, `zero_result_anomaly`, or `pagination_incomplete` is ingested only as `complete: false`, cannot deactivate, and does not update successful-source metadata.
- A qualification-only warning remains a trusted success.
- Returned incomplete, invalid, thrown, and policy-blocked retries retain the best valid partial and safe combined diagnostics. The later trusted-complete regression proves completion supersedes an earlier partial.
- Fake-clock boundary regressions cross the deadline during `markSourceAttempted` and retry sleep; adapter invocation counts remain zero and one respectively.
- Every normal, partial, invalid, unsupported, adapter-error, ingestion-error, and deadline-not-started lease attempts a terminal scan/health write and release in `finally`.
- Two consecutive queue/global deadline misses preserve the source status and both counters, proving orchestration pressure cannot produce `cost_blocked`.

## Crash-safe stale finalizer contract

The database primitive locks and rechecks the scan row, verifies `github_actions`, `running`, `startedAt + 20 minutes <= now`, and no source lease whose expiry is later than `now`. It then queries sorted, deduplicated discovered `apply_now` job IDs, transitions `running -> partial`, and inserts the immediate outbox in that same transaction.

Task 10 must reuse this exact durable contract:

```text
idempotency key: immediate:<scanRunId>:<sha256(comma-joined sorted job IDs)>
payload:         { scanRunId, jobIds }
```

With no job IDs, the transition commits without an outbox. The two-connection regression proves one transition/outbox winner and one no-op loser. Live workflows, active leases, and already-terminal/concurrent-loser runs are not finalized. A process crash after commit cannot lose the notification batch because Task 10 will claim the durable outbox rather than an in-memory returned list.

## Verification

```text
pnpm install --offline --frozen-lockfile
Already up to date

pnpm build
pnpm typecheck
pnpm lint
all exited 0 after the lint-only unused-import correction

pnpm prettier --check apps/web/src/server/services \
  packages/db/src/company-source-repository.ts packages/db/src/ingest-result.ts \
  packages/db/src/ingest-result.test.ts packages/db/src/scan-repository.ts \
  packages/db/src/repositories.test.ts
All matched files use Prettier code style!

git diff --check
exit 0

DATABASE_URL=postgresql://postgres@127.0.0.1:55432/job_monitor_task9_fix1_verify \
  pnpm --filter @job-monitor/db db:migrate
migrations applied successfully

pnpm --filter @job-monitor/db db:generate --name task9_fix1_drift
No schema changes, nothing to migrate

git diff --exit-code 3f9e4ba -- packages/db/drizzle packages/db/src/schema.ts
exit 0
```

## Self-review and concerns

- No schema or migration changed. The stale finalizer deliberately reuses the existing outbox table and immediate notification type.
- The 100-source lightweight cap is intentionally conservative for a personal deployment. Requested scans remain capped at one inside the atomic query regardless of the caller's general limit.
- The stale candidate query is only an efficiency filter; all correctness and concurrency decisions are repeated under the database transaction fence.
- No email is sent by Task 9. Only the minimal durable immediate-outbox staging authorized for stale workflow recovery was pulled forward.

---

# Task 9 fix round 2 — terminal scan race fences

Commit: pending (`fix: fence terminal scan races`).

## RED evidence

Concern 1 was encoded before production changes. The reusable core trust test failed because `isTrustedScrapeResult` did not exist:

```text
pnpm vitest run packages/core/src/contracts.test.ts
Test Files 1 failed (1)
Tests 4 failed | 5 passed (9)
TypeError: isTrustedScrapeResult is not a function
```

Both real-Postgres ingestion variants then proved the defect independently:

```text
TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/job_monitor \
  pnpm vitest run packages/db/src/ingest-result.test.ts --no-file-parallelism
Test Files 1 failed (1)
Tests 4 failed | 27 passed (31)
expected inactivated: 0, received inactivated: 1
```

The four database failures were confirmed-empty results carrying `zero_result_anomaly` or `pagination_incomplete`, through both `ingestScrapeResult` and `ingestScrapeResultWithSourceScan`.

Concern 2's controlled two-connection races failed before a scan-row-fenced browser ingestion variant and transaction-level stale finalizer existed:

```text
TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/job_monitor \
  pnpm vitest run packages/db/src/ingest-result.test.ts --no-file-parallelism
Test Files 1 failed (1)
Tests 2 failed | 31 passed (33)
TypeError: ingestBrowserScrapeResultInTransaction is not a function
TypeError: finalizeStaleBrowserRunInTransaction is not a function
```

Concern 3's completion-CAS tests then reproduced both the old return contract and the terminal overwrite:

```text
TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/job_monitor \
  pnpm vitest run packages/db/src/repositories.test.ts --no-file-parallelism
Test Files 1 failed (1)
Tests 3 failed | 46 passed (49)
expected completed.finalized true, received undefined
TypeError: completeScanRunInTransaction is not a function
expected stale partial state, received overwritten complete state
```

Concern 4's web and database history regressions failed on the missing expected-source propagation and invariant:

```text
pnpm vitest run apps/web/src/server/services/run-lightweight-scan.test.ts --no-file-parallelism
Test Files 1 failed (1)
Tests 2 failed | 44 passed (46)
requested expectedSources: 1 missing
zero-source expectedSources: 0 missing

TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/job_monitor \
  pnpm vitest run packages/db/src/repositories.test.ts --no-file-parallelism
Test Files 1 failed (1)
Tests 2 failed | 48 passed (50)
expected expectedSources 1, received 0
completedSources 1 > expectedSources 0 resolved instead of rejecting
```

The browser fence's explicit runtime/lease mutation check was also run RED before restoring those guards:

```text
TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/job_monitor \
  pnpm vitest run packages/db/src/ingest-result.test.ts --no-file-parallelism
Test Files 1 failed (1)
Tests 2 failed | 33 passed (35)
non-browser scan resolved instead of scan_not_browser conflict
expired source lease resolved and wrote a job instead of source_lease_inactive conflict
```

The final lease-cleanup audit added one more durable-run RED regression:

```text
TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/job_monitor \
  pnpm vitest run packages/db/src/repositories.test.ts --no-file-parallelism
Test Files 1 failed (1)
Tests 1 failed | 50 passed (51)
expected expectedSources 1 immediately after lease, received 0
```

The same regression also requires that a terminal scan cannot acquire an unrelated source lease.

## GREEN implementation and evidence

### Central trusted completeness

`isTrustedScrapeResult` is now a core export used by web orchestration and the database reconciliation boundary. Trust requires all three conditions: `complete`, at least one job or `emptyResultConfirmed`, and diagnostics containing only `qualification_parse_warning`. The database no longer relies on the web caller to coerce trust-breaking results.

Real-Postgres tests cover `zero_result_anomaly`, `pagination_incomplete`, and qualification-only warnings through both `ingestScrapeResult` and the atomic `ingestScrapeResultWithSourceScan` path. The two trust-breaking categories leave the existing job active; qualification-only confirmed-empty input may reconcile it inactive.

### Browser ingestion/finalization fence

`ingestBrowserScrapeResultWithSourceScan` and its transaction-level implementation acquire the durable `scan_runs` row lock first. Under that lock they require:

- `runtime = github_actions`;
- `status = running`;
- the specific source's lease owner equals the scan run; and
- its lease expiry is strictly later than the server-supplied observation time.

Only then may the shared atomic source-scan/job/version/event ingestion run. Conflicts are exported as `BrowserIngestionConflictError` with stable codes including `scan_already_finalized`, which Task 11 can map to HTTP 409.

Controlled real-Postgres races use two worker connections plus an observer that confirms one query is waiting on the scan-row lock:

- ingestion holds/wins: it commits its discovered apply-now event, then the stale finalizer hashes and stages that exact job ID;
- stale finalizer holds/wins: it stages the already accumulated apply-now event, late ingestion resumes after commit and rejects with `scan_already_finalized`, and source-scan/job/version/event row counts remain unchanged.

Separate mutation tests prove non-browser scans and expired source leases reject before writes. The outbox contract remains byte-for-byte unchanged:

```text
idempotency key: immediate:<scanRunId>:<sha256(comma-joined sorted job IDs)>
payload:         { scanRunId, jobIds }
```

### Terminal completion compare-and-set

`completeScanRun` now performs `running -> terminal` compare-and-set and returns `{ finalized, run }`. When another transaction already finalized the row, it returns the preserved durable run with `finalized: false`; it never overwrites that terminal status, summary, or outbox decision. Unknown run IDs still reject.

Two controlled lock-order regressions prove normal completion first prevents stale finalization, while stale partial finalization first remains partial when normal completion resumes. The production database scan port awaits the compare-and-set result without treating `finalized: false` as an error, so both normal and best-effort failure completion are benign losers.

### Expected-source terminal history

The orchestration service records the leased row count and supplies `expectedSources` on every terminal compare-and-set. Normal completion passes the exact leased count; failure after leasing retains that count; pre-lease failures and duplicate recovery use zero. The database atomically persists expected and completed counts with the terminal status and rejects noninteger, negative, or `completedSources > expectedSources` inputs.

Focused web regressions cover requested-source history (`expectedSources = completedSources = 1`) and a zero-source run (`0/0`). A database regression starts at the production pre-lease value zero and proves terminal completion persists `1/1`; the invalid `0/1` history is rejected while the run remains running.

Durable-run leasing also acquires the scan row first, refuses terminal scans, and persists the count of its currently unexpired owned leases immediately in the same transaction as source leasing. This closes the pre-terminal history window while final CAS still records the authoritative terminal count. Repository-only lease owners without a durable scan row retain their lower-level behavior.

### Lock order and lease cleanup audit

All operations that can race on browser terminal state use the same first lock: `scan_runs`.

```text
browser ingestion: scan_runs -> specific sources row -> ingestion's source lock
stale finalizer:   scan_runs -> read lease eligibility -> events/outbox
normal completion: scan_runs update/CAS
durable leasing:   scan_runs -> eligible source rows
```

No durable-run path locks a source and then attempts the scan row, so these new operations do not introduce a reverse-order deadlock. A losing browser ingestion transaction rolls back before inserting anything, and a terminal run cannot acquire a fresh lease. Expired lease metadata is safe to retain: leasing admits expired rows and atomically replaces owner/expiry; ordinary orchestrator release remains owner-fenced in `finally`.

## Final verification

```text
pnpm vitest run apps/web/src/server/services packages/adapters packages/core packages/config
Test Files 16 passed (16)
Tests 178 passed (178)

TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/job_monitor \
  pnpm vitest run packages/db --no-file-parallelism
Test Files 3 passed (3)
Tests 91 passed (91)

pnpm install --offline --frozen-lockfile
Already up to date

pnpm build
pnpm typecheck
pnpm lint
all exited 0

pnpm prettier --check apps/web/src/server/services packages/core/src/contracts.ts \
  packages/core/src/contracts.test.ts packages/db/src/ingest-result.ts \
  packages/db/src/ingest-result.test.ts packages/db/src/scan-repository.ts \
  packages/db/src/repositories.test.ts
All matched files use Prettier code style!

git diff --check
exit 0

DATABASE_URL=postgresql://postgres@127.0.0.1:55432/job_monitor_task9_fix2_verify \
  pnpm --filter @job-monitor/db db:migrate
migrations applied successfully

pnpm --filter @job-monitor/db db:generate --name task9_fix2_drift
No schema changes, nothing to migrate

git diff --exit-code ac04de7 -- packages/db/drizzle packages/db/src/schema.ts
exit 0
```

## Fix round 2 self-review

- No schema or migration changed.
- Ordinary Vercel ingestion remains on the existing transaction path; only the browser variant adds the scan/lease fence.
- The transaction-level helpers exist so concurrency behavior can be deterministically exercised while the public APIs still own transaction creation.
- The stale outbox key hashing and payload are unchanged for Task 10.
- No route, auth, email sender, UI, or network behavior was added.

---

# Task 9 fix round 3 — authoritative durable scan counts

Commit: pending (`fix: preserve durable scan counts`).

## RED evidence

The web port regressions were written first to remove all caller-authored terminal counts and cover duplicate recovery, pre-lease failure, requested/zero-source completion, multi-source settled work, and a normal-completion write failure followed by best-effort failure:

```text
pnpm vitest run apps/web/src/server/services/run-lightweight-scan.test.ts --no-file-parallelism
Test Files 1 failed (1)
Tests 7 failed | 40 passed (47)
expected completion input not to have expectedSources; received 0, 1, 2, or 3
```

The post-lease failure regression persisted two fake source outcomes, forced the first terminal write to throw, observed the second failed-terminal attempt, and proved both attempts still carried caller-authored counts before the fix.

The repository regressions then exercised durable expected counts, zero-source runs, one and two persisted source outcomes, clamping, and stale finalization against PostgreSQL:

```text
TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/job_monitor \
  pnpm vitest run packages/db/src/repositories.test.ts --no-file-parallelism
Test Files 1 failed (1)
Tests 6 failed | 47 passed (53)
durable expected count: expected 1, received 0
zero-source terminal count: expected 0, received 99
one/two durable source scans: expected 1/2, received 0
bounded count: expected 1, received 99
stale completed count: expected 1, received 0
```

## GREEN implementation

The terminal service and repository contracts no longer accept `expectedSources` or `completedSources`. This prevents typed Task 11 and web callers from authoring history. PostgreSQL remains the authority:

- leasing persists `expected_sources` while holding the `scan_runs` lock;
- normal completion locks `scan_runs`, rejects unknown IDs, preserves an already-terminal winner, and never writes `expected_sources`;
- normal and failed completion count distinct persisted `source_scans` inside that same transaction and clamp the result to durable `expected_sources`;
- stale browser finalization performs the same count after locking `scan_runs` and checking lease expiry, then stores it in the same status/outbox transaction;
- orchestration sends only status, finish time, and summary for both normal and best-effort failure paths, so a retry after settled source outcomes cannot reset durable counts.

The real-PostgreSQL tests also pass deliberately forged legacy count properties to the public repository at runtime. They demonstrate that untyped/older callers cannot reduce durable expected history, inflate or under-report completed history, or violate the bound. The zero-source, one-source, and two-source paths are covered. The concurrent stale finalizer test proves one persisted source outcome is retained alongside the unchanged deterministic Task 10 outbox.

```text
pnpm vitest run apps/web/src/server/services/run-lightweight-scan.test.ts --no-file-parallelism
Test Files 1 passed (1)
Tests 47 passed (47)

TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/job_monitor \
  pnpm vitest run packages/db/src/repositories.test.ts --no-file-parallelism
Test Files 1 passed (1)
Tests 53 passed (53)
```

## Lock order and invariant audit

All competing browser operations still acquire `scan_runs` first. Terminal completion and stale finalization count `source_scans` only after that lock; browser ingestion acquires the scan lock before its specific source lease fence and ingestion work. No source-to-scan reverse lock was added. The `running` compare-and-set remains in the terminal update, so an already-terminal run is returned unchanged. The stale outbox key and payload remain byte-for-byte unchanged:

```text
immediate:<scanRunId>:<sha256(comma-joined sorted IDs)>
{ scanRunId, jobIds }
```

## Final verification

```text
pnpm vitest run apps/web/src/server/services packages/adapters packages/core packages/config
Test Files 16 passed (16)
Tests 179 passed (179)

TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/job_monitor \
  pnpm vitest run packages/db --no-file-parallelism
Test Files 3 passed (3)
Tests 93 passed (93)

pnpm install --offline --frozen-lockfile
Already up to date

pnpm build
pnpm typecheck
pnpm lint
all exited 0

pnpm prettier --check apps/web/src/server/services/run-lightweight-scan.ts \
  apps/web/src/server/services/run-lightweight-scan.test.ts \
  apps/web/src/server/services/database-scan-ports.ts \
  packages/db/src/scan-repository.ts packages/db/src/repositories.test.ts \
  .superpowers/sdd/2026-08-26-personal-job-monitor/task-9-report.md
All matched files use Prettier code style!

git diff --check
exit 0

DATABASE_URL=postgresql://postgres@127.0.0.1:55432/job_monitor_task9_fix3_verify \
  pnpm --filter @job-monitor/db db:migrate
migrations applied successfully

pnpm --filter @job-monitor/db db:generate --name task9_fix3_drift
No schema changes, nothing to migrate

git diff --exit-code d307b84ec6d7528d86b19a4da484842e69c91fd9 -- \
  packages/db/drizzle packages/db/src/schema.ts
exit 0

/opt/homebrew/opt/postgresql@15/bin/pg_ctl \
  -D /tmp/job-monitor-task9-fix1.ROVvpa/data stop -m fast
server stopped
127.0.0.1:55432 - no response
```

## Fix round 3 self-review

- Durable `expected_sources` is written only by run creation/leasing and is never downgraded by terminal code.
- Durable `completed_sources` is computed from distinct persisted outcomes and cannot exceed durable expected work.
- Duplicate recovery, normal failure recovery, stale finalization, terminal CAS races, and unknown IDs retain their established behavior.
- Browser ingestion/finalizer fencing, lease cleanup, trust handling, and the immediate outbox contract were not changed.
- No schema, migration, route, auth, notification sender, UI, or network behavior changed.
