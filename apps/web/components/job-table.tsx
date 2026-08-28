import type { DashboardJobView } from "../src/server/queries/dashboard";
import { formatDenverTimestamp } from "../src/dashboard-format";

function safeHttpsUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2_048) return null;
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

function stringValues(value: unknown, limit = 20): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .slice(0, limit)
    .map((item) => item.trim().slice(0, 500));
}

function matchLabel(job: DashboardJobView): string {
  if (job.matchCategory === "excluded") return "Excluded";
  if (job.companyKind === "goal" || job.matchCategory === "goal") return "Goal company";
  return "Standard company";
}

function seniorityLabel(value: unknown): string {
  if (typeof value !== "string" || value === "unknown" || !value) return "Not specified";
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function JobTable({
  jobs,
  nextHref,
}: {
  jobs: DashboardJobView[];
  nextHref: string | null;
}) {
  if (jobs.length === 0) {
    return (
      <section className="empty-state" aria-labelledby="empty-jobs-heading">
        <h2 id="empty-jobs-heading">No jobs match these filters.</h2>
        <p>Reset the filters or wait for the next completed scan.</p>
        <a className="button" href="/jobs">
          View all job history
        </a>
      </section>
    );
  }

  return (
    <>
      <div className="table-scroll" tabIndex={0} aria-label="Scrollable job history table">
        <table className="job-table">
          <caption>Job history</caption>
          <thead>
            <tr>
              <th scope="col">Company and title</th>
              <th scope="col">Location</th>
              <th scope="col">Match</th>
              <th scope="col">Seniority</th>
              <th scope="col">Status</th>
              <th scope="col">First seen</th>
              <th scope="col">Last seen</th>
              <th scope="col">Details</th>
            </tr>
          </thead>
          <tbody>
            {jobs.map((job) => {
              const locations = stringValues(job.locations);
              const applicationUrl = safeHttpsUrl(job.applicationUrl);
              return (
                <tr key={job.id}>
                  <th scope="row">
                    <span>{job.companyName}</span>
                    <strong>{job.title}</strong>
                    <small>{job.sourceName}</small>
                  </th>
                  <td>{locations.length > 0 ? locations.join(" · ") : "Not provided"}</td>
                  <td>{matchLabel(job)}</td>
                  <td>{seniorityLabel(job.seniority)}</td>
                  <td>
                    <span className={`activity-state ${job.active ? "is-active" : "is-inactive"}`}>
                      {job.active ? "Active" : "Inactive"}
                    </span>
                    {!job.active ? (
                      <small>
                        Inactive {formatDenverTimestamp(job.inactiveAt, "date not recorded")}
                      </small>
                    ) : null}
                  </td>
                  <td>{formatDenverTimestamp(job.firstSeenAt)}</td>
                  <td>
                    {formatDenverTimestamp(job.lastSeenAt)}
                    {!job.active ? (
                      <small>Last seen {formatDenverTimestamp(job.lastSeenAt)}</small>
                    ) : null}
                  </td>
                  <td>
                    <a className="text-link" href={`/jobs/${job.id}`}>
                      <span aria-hidden="true">View details</span>
                      <span className="sr-only">View {job.title}</span>
                    </a>
                    {applicationUrl ? (
                      <a
                        className="text-link"
                        href={applicationUrl}
                        target="_blank"
                        rel="noreferrer noopener"
                        aria-label={`Apply for ${job.title}`}
                      >
                        Apply
                      </a>
                    ) : (
                      <small>Application link unavailable</small>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {nextHref ? (
        <nav className="pagination" aria-label="Job history pagination">
          <a className="button button-secondary" href={nextHref}>
            Next page
          </a>
        </nav>
      ) : null}
    </>
  );
}
