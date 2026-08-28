import { notFound } from "next/navigation";
import { z } from "zod";
import {
  QualificationSection,
  SafeDescription,
} from "../../../../components/qualification-section";
import { formatDenverTimestamp } from "../../../../src/dashboard-format";
import { requireAdmin } from "../../../../src/auth";
import { readJobDetail } from "../../../../src/server/queries/dashboard-runtime";
import type {
  DashboardJobDetailView,
  JobVersionView,
} from "../../../../src/server/queries/dashboard";

function safeHttpsUrl(value: string | null): string | null {
  if (!value || value.length > 2_048) return null;
  try {
    const url = new URL(value);
    const normalized = url.toString();
    return url.protocol === "https:" && !url.username && !url.password && normalized.length <= 2_048
      ? normalized
      : null;
  } catch {
    return null;
  }
}

function titleCase(value: string): string {
  return value
    .replaceAll("_", " ")
    .replaceAll("-", " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function stringList(values: unknown, empty: string) {
  const items = Array.isArray(values)
    ? values
        .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
        .slice(0, 50)
    : [];
  return items.length > 0 ? (
    <ul>
      {items.map((item, index) => (
        <li key={`${index}-${item}`}>{item}</li>
      ))}
    </ul>
  ) : (
    <p className="empty-copy">{empty}</p>
  );
}

function CompensationFacts({
  value,
}: {
  value: Pick<
    DashboardJobDetailView | JobVersionView,
    | "compensationMin"
    | "compensationMax"
    | "compensationCurrency"
    | "compensationInterval"
    | "compensationText"
  >;
}) {
  return (
    <dl className="definition-grid compact-definitions">
      <div>
        <dt>Minimum amount</dt>
        <dd>{value.compensationMin?.toLocaleString("en-US") ?? "Not recorded"}</dd>
      </div>
      <div>
        <dt>Maximum amount</dt>
        <dd>{value.compensationMax?.toLocaleString("en-US") ?? "Not recorded"}</dd>
      </div>
      <div>
        <dt>Currency</dt>
        <dd>{value.compensationCurrency ?? "Not recorded"}</dd>
      </div>
      <div>
        <dt>Interval</dt>
        <dd>{value.compensationInterval ?? "Not recorded"}</dd>
      </div>
      <div className="definition-wide">
        <dt>Source compensation text</dt>
        <dd>{value.compensationText ?? "Not provided"}</dd>
      </div>
    </dl>
  );
}

export default async function JobDetailPage({ params }: { params: Promise<{ jobId: string }> }) {
  await requireAdmin();
  const parsedId = z.uuid().safeParse((await params).jobId);
  if (!parsedId.success) notFound();
  const job = await readJobDetail(parsedId.data);
  if (!job) notFound();
  const applicationUrl = safeHttpsUrl(job.applicationUrl);

  return (
    <article className="page-stack narrow-page">
      <header className="page-header job-detail-header">
        <div>
          <p className="eyebrow">{job.companyName}</p>
          <h1>{job.title}</h1>
          <p>
            {job.sourceName} · {job.companyKind === "goal" ? "Goal company" : "Standard company"}
          </p>
        </div>
        {applicationUrl ? (
          <a className="button" href={applicationUrl} target="_blank" rel="noreferrer noopener">
            Apply on source site
          </a>
        ) : (
          <span className="button-disabled">Application link unavailable</span>
        )}
      </header>

      <section className="facts-card" aria-labelledby="job-facts-heading">
        <div className="section-heading compact-heading">
          <div>
            <p className="eyebrow">Current observation</p>
            <h2 id="job-facts-heading">Job facts</h2>
          </div>
          <span className={`activity-state ${job.active ? "is-active" : "is-inactive"}`}>
            {job.active ? "Active" : "Inactive"}
          </span>
        </div>
        <dl className="definition-grid">
          <div>
            <dt>Title family</dt>
            <dd>{job.titleFamily ? titleCase(job.titleFamily) : "Not recorded"}</dd>
          </div>
          <div>
            <dt>Seniority</dt>
            <dd>{job.seniority === "unknown" ? "Not specified" : titleCase(job.seniority)}</dd>
          </div>
          <div>
            <dt>Remote status</dt>
            <dd>{titleCase(job.remoteStatus)}</dd>
          </div>
          <div>
            <dt>Match</dt>
            <dd>{job.matchCategory === "goal" ? "Goal company" : titleCase(job.matchCategory)}</dd>
          </div>
          <div>
            <dt>First seen</dt>
            <dd>{formatDenverTimestamp(job.firstSeenAt)}</dd>
          </div>
          <div>
            <dt>Last seen</dt>
            <dd>{formatDenverTimestamp(job.lastSeenAt)}</dd>
          </div>
          {!job.active ? (
            <div>
              <dt>Inactive since</dt>
              <dd>{formatDenverTimestamp(job.inactiveAt, "Not recorded")}</dd>
            </div>
          ) : null}
          <div>
            <dt>Source posted</dt>
            <dd>{formatDenverTimestamp(job.sourcePostedAt, "Not recorded")}</dd>
          </div>
          <div>
            <dt>Source updated</dt>
            <dd>{formatDenverTimestamp(job.sourceUpdatedAt, "Not recorded")}</dd>
          </div>
          <div>
            <dt>Source valid through</dt>
            <dd>{formatDenverTimestamp(job.sourceValidThrough, "Not recorded")}</dd>
          </div>
        </dl>
      </section>

      <section className="facts-card" aria-labelledby="locations-heading">
        <h2 id="locations-heading">Locations</h2>
        {stringList(job.locations, "Location not provided by the source.")}
      </section>

      <section className="facts-card" aria-labelledby="compensation-heading">
        <h2 id="compensation-heading">Compensation</h2>
        <CompensationFacts value={job} />
      </section>

      <QualificationSection
        minimumRequirements={job.minimumRequirements}
        preferredQualifications={job.preferredQualifications}
        confidence={job.qualificationConfidence}
      />

      <section className="facts-card" aria-labelledby="description-heading">
        <h2 id="description-heading">Description</h2>
        <SafeDescription html={job.descriptionHtml} textFallback={job.descriptionText} />
      </section>

      <section className="facts-card" aria-labelledby="match-reasons-heading">
        <h2 id="match-reasons-heading">Match reasons</h2>
        {stringList(job.matchReasons, "No match reasons were recorded.")}
      </section>

      <section className="facts-card" aria-labelledby="timeline-heading">
        <div className="section-heading compact-heading">
          <div>
            <p className="eyebrow">Observation history</p>
            <h2 id="timeline-heading">Timeline</h2>
          </div>
          <span>{job.events.length} shown</span>
        </div>
        {job.events.length > 0 ? (
          <ol className="timeline-list">
            {job.events.map((event) => (
              <li key={event.id}>
                <div>
                  <strong>{titleCase(event.eventType)}</strong>
                  <span>{formatDenverTimestamp(event.createdAt)}</span>
                </div>
                <p>
                  {titleCase(event.matchCategory)} · {titleCase(event.scanRuntime)} ·{" "}
                  {titleCase(event.scanTrigger)} · {titleCase(event.scanStatus)}
                </p>
                <a className="text-link" href={`/scans/${event.scanRunId}`}>
                  View scan run
                </a>
              </li>
            ))}
          </ol>
        ) : (
          <p className="empty-copy">No observation events were recorded.</p>
        )}
        {job.eventsTruncated ? (
          <p className="bounded-notice">Only the newest 250 events are shown.</p>
        ) : null}
      </section>

      <section aria-labelledby="versions-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">Normalized content</p>
            <h2 id="versions-heading">Content versions</h2>
          </div>
          <span>{job.versions.length} shown</span>
        </div>
        {job.versions.length > 0 ? (
          <ol className="version-list">
            {job.versions.map((version, index) => (
              <li key={version.id}>
                <details open={index === 0}>
                  <summary>
                    Version observed {formatDenverTimestamp(version.observedAt)} ·{" "}
                    {titleCase(version.scanStatus)}
                  </summary>
                  <dl className="definition-grid compact-definitions">
                    <div>
                      <dt>Content hash</dt>
                      <dd>
                        <code>{version.contentHash}</code>
                      </dd>
                    </div>
                    <div>
                      <dt>Source scan</dt>
                      <dd>
                        <a href={`/scans/${version.scanRunId}`}>{version.sourceScanId}</a>
                      </dd>
                    </div>
                    <div>
                      <dt>Locations</dt>
                      <dd>
                        {version.locations.length > 0
                          ? version.locations.join(" · ")
                          : "Not provided"}
                      </dd>
                    </div>
                    <div>
                      <dt>Qualification confidence</dt>
                      <dd>
                        {version.qualificationConfidence
                          ? titleCase(version.qualificationConfidence)
                          : "Not recorded"}
                      </dd>
                    </div>
                  </dl>
                  <CompensationFacts value={version} />
                  <div className="version-copy-grid">
                    <div>
                      <h3>Minimum requirements</h3>
                      {stringList(version.minimumRequirements, "None recorded.")}
                    </div>
                    <div>
                      <h3>Preferred qualifications</h3>
                      {stringList(version.preferredQualifications, "None recorded.")}
                    </div>
                  </div>
                  <h3>Description at this version</h3>
                  <SafeDescription
                    html={version.descriptionHtml}
                    textFallback={version.descriptionText}
                  />
                </details>
              </li>
            ))}
          </ol>
        ) : (
          <div className="empty-state compact-empty-state">
            <h3>No content versions recorded.</h3>
            <p>The current normalized job record remains available above.</p>
          </div>
        )}
        {job.versionsTruncated ? (
          <p className="bounded-notice">Only the newest 100 versions are shown.</p>
        ) : null}
      </section>
    </article>
  );
}
