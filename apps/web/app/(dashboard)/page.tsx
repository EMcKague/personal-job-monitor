import type { SourceStatus } from "@job-monitor/db";
import { HealthBadge } from "../../components/health-badge";
import { StatCard } from "../../components/stat-card";
import { formatDenverTimestamp, formatDuration } from "../../src/dashboard-format";
import { requireAdmin } from "../../src/auth";
import { readOverviewDashboard } from "../../src/server/queries/dashboard-runtime";
import type { ScanSummaryView } from "../../src/server/queries/source-dashboard";

const healthStatuses: SourceStatus[] = [
  "healthy",
  "warning",
  "failing",
  "unsupported",
  "policy_blocked",
  "cost_blocked",
  "paused",
];

function scanStatusLabel(status: ScanSummaryView["status"]): string {
  return status.charAt(0).toUpperCase() + status.slice(1);
}

function ScanSummary({ title, scan }: { title: string; scan: ScanSummaryView | null }) {
  return (
    <article className="scan-card">
      <div>
        <p className="eyebrow">Latest terminal run</p>
        <h2>{title}</h2>
      </div>
      {scan ? (
        <>
          <p className={`run-status run-${scan.status}`}>{scanStatusLabel(scan.status)}</p>
          <dl className="definition-grid compact-definitions">
            <div>
              <dt>Finished</dt>
              <dd>{formatDenverTimestamp(scan.finishedAt)}</dd>
            </div>
            <div>
              <dt>Duration</dt>
              <dd>{formatDuration(scan.finishedAt.getTime() - scan.startedAt.getTime())}</dd>
            </div>
            <div>
              <dt>Succeeded</dt>
              <dd>{scan.sourcesSucceeded}</dd>
            </div>
            <div>
              <dt>Failed</dt>
              <dd>{scan.sourcesFailed}</dd>
            </div>
          </dl>
        </>
      ) : (
        <p className="empty-copy">No completed scan is available yet.</p>
      )}
    </article>
  );
}

function diagnosticLabel(value: string): string {
  return value.replaceAll("_", " ");
}

export default async function OverviewPage() {
  await requireAdmin();
  const overview = await readOverviewDashboard(new Date());

  return (
    <div className="page-stack">
      <header className="page-header">
        <div>
          <p className="eyebrow">Operations overview</p>
          <h1>Job monitor status</h1>
          <p>
            A concise view of scan delivery, newly discovered work, and sources that need your
            attention.
          </p>
        </div>
        <a className="button" href="/sources/new">
          Add source
        </a>
      </header>

      <section className="scan-grid" aria-label="Latest scan runs">
        <ScanSummary title="Lightweight scan" scan={overview.lastLightweightScan} />
        <ScanSummary title="Browser scan" scan={overview.lastBrowserScan} />
      </section>

      <section aria-labelledby="delivery-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">Delivery window</p>
            <h2 id="delivery-heading">Notifications and discoveries</h2>
          </div>
          <p>
            Last successful digest: {formatDenverTimestamp(overview.lastDeliveredDigestAt, "Never")}
          </p>
        </div>
        <div className="stat-grid">
          <StatCard
            label="New since last digest"
            value={overview.newStandardJobs}
            detail="Apply-now jobs"
          />
          <StatCard
            label="New since last digest"
            value={overview.newGoalJobs}
            detail="Goal-company jobs"
          />
          <StatCard
            label="Window started"
            value={formatDenverTimestamp(overview.discoveryWindowStartedAt)}
            detail={overview.lastDeliveredDigestAt ? "Digest cutoff" : "24-hour fallback"}
          />
        </div>
      </section>

      <section aria-labelledby="health-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">Source fleet</p>
            <h2 id="health-heading">Health totals</h2>
          </div>
          <a className="text-link" href="/sources">
            View all sources
          </a>
        </div>
        <div className="health-total-grid">
          {healthStatuses.map((status) => (
            <article className="health-total" key={status}>
              <HealthBadge status={status} />
              <strong
                aria-label={`${status.replaceAll("_", " ")}: ${overview.healthTotals[status]}`}
              >
                {overview.healthTotals[status]}
              </strong>
            </article>
          ))}
        </div>
      </section>

      <section aria-labelledby="attention-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">Review queue</p>
            <h2 id="attention-heading">Sources requiring attention</h2>
          </div>
          <span>{overview.attentionSources.length} shown</span>
        </div>
        {overview.attentionSources.length === 0 ? (
          <div className="empty-state compact-empty-state">
            <h3>Nothing needs attention.</h3>
            <p>Every configured source is currently healthy.</p>
          </div>
        ) : (
          <ul className="attention-list">
            {overview.attentionSources.map((source) => (
              <li key={source.id}>
                <div className="attention-title">
                  <div>
                    <a href={`/sources/${source.id}`}>{source.companyName}</a>
                    <span>{source.sourceName}</span>
                  </div>
                  <HealthBadge status={source.status} />
                </div>
                {source.diagnostics.length === 0 ? (
                  <p>No diagnostic detail is available.</p>
                ) : (
                  <ul className="inline-diagnostics">
                    {source.diagnostics.map((diagnostic, index) => (
                      <li key={`${diagnostic.category}-${index}`}>
                        <strong>{diagnosticLabel(diagnostic.category)}:</strong>{" "}
                        {diagnostic.message}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
