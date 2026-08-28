import type { SourceRuntime, SourceStatus } from "@job-monitor/db";
import { formatDenverTimestamp, formatDuration } from "../src/dashboard-format";
import { HealthBadge } from "./health-badge";

export type SourceTableRow = {
  id: string;
  companyName: string;
  sourceName: string;
  url: string;
  adapterType: string;
  runtime: SourceRuntime;
  status: SourceStatus;
  lastAttemptedAt: Date | null;
  lastSucceededAt: Date | null;
  latestDurationMs: number | null;
  latestObservedCount: number | null;
  lastMatchAt: Date | null;
};

function sourceUrlLabel(value: string): string {
  try {
    const url = new URL(value);
    return `${url.hostname}${url.pathname === "/" ? "" : url.pathname}`;
  } catch {
    return "Career URL";
  }
}

export function SourceTable({ sources }: { sources: SourceTableRow[] }) {
  if (sources.length === 0) {
    return (
      <section className="empty-state" aria-labelledby="empty-sources-heading">
        <h2 id="empty-sources-heading">No sources configured yet.</h2>
        <p>Add a public career URL to classify it and begin monitoring.</p>
        <a className="button" href="/sources/new">
          Add your first source
        </a>
      </section>
    );
  }

  return (
    <div className="table-scroll" tabIndex={0} aria-label="Scrollable source table">
      <table className="source-table">
        <caption>Configured career sources</caption>
        <thead>
          <tr>
            <th scope="col">Company</th>
            <th scope="col">Career URL</th>
            <th scope="col">Effective adapter</th>
            <th scope="col">Effective runtime</th>
            <th scope="col">Status</th>
            <th scope="col">Last attempt</th>
            <th scope="col">Last success</th>
            <th scope="col">Duration</th>
            <th scope="col">Observed jobs</th>
            <th scope="col">Last match</th>
          </tr>
        </thead>
        <tbody>
          {sources.map((source) => (
            <tr key={source.id}>
              <th scope="row">
                <a href={`/sources/${source.id}`}>{source.companyName}</a>
                <small>{source.sourceName}</small>
              </th>
              <td>
                <a href={source.url} target="_blank" rel="noreferrer noopener">
                  {sourceUrlLabel(source.url)}
                </a>
              </td>
              <td>
                <code>{source.adapterType}</code>
              </td>
              <td>
                <code>{source.runtime}</code>
              </td>
              <td>
                <HealthBadge status={source.status} />
              </td>
              <td>{formatDenverTimestamp(source.lastAttemptedAt, "Never")}</td>
              <td>{formatDenverTimestamp(source.lastSucceededAt, "Never")}</td>
              <td>{formatDuration(source.latestDurationMs)}</td>
              <td>{source.latestObservedCount ?? "Not available"}</td>
              <td>{formatDenverTimestamp(source.lastMatchAt, "Never")}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
