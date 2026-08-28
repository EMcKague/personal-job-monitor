import { formatDenverTimestamp, formatDuration } from "../../../src/dashboard-format";
import { requireAdmin } from "../../../src/auth";
import {
  DashboardValidationError,
  parseHistorySearchParams,
  type ScanRunView,
} from "../../../src/server/queries/dashboard";
import { readScanRuns } from "../../../src/server/queries/dashboard-runtime";

type SearchParams = Record<string, string | string[] | undefined>;

function titleCase(value: string): string {
  return value.replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function ScanTable({ scans, nextCursor }: { scans: ScanRunView[]; nextCursor: string | null }) {
  if (scans.length === 0) {
    return (
      <section className="empty-state" aria-labelledby="empty-scans-heading">
        <h2 id="empty-scans-heading">No scan runs recorded yet.</h2>
        <p>Completed and in-progress lightweight or browser scans will appear here.</p>
      </section>
    );
  }
  return (
    <>
      <div className="table-scroll" tabIndex={0} aria-label="Scrollable scan history table">
        <table className="operations-table">
          <caption>Scan run history</caption>
          <thead>
            <tr>
              <th scope="col">Started</th>
              <th scope="col">Runtime</th>
              <th scope="col">Trigger and slot</th>
              <th scope="col">Status</th>
              <th scope="col">Sources</th>
              <th scope="col">Duration</th>
              <th scope="col">Details</th>
            </tr>
          </thead>
          <tbody>
            {scans.map((scan) => (
              <tr key={scan.id}>
                <th scope="row">{formatDenverTimestamp(scan.startedAt)}</th>
                <td>{titleCase(scan.runtime)}</td>
                <td>
                  {titleCase(scan.trigger)}
                  <small>{scan.slot ?? "No slot"}</small>
                </td>
                <td>
                  <span className={`operation-state operation-${scan.status}`}>
                    {titleCase(scan.status)}
                  </span>
                  <small>Finished {formatDenverTimestamp(scan.finishedAt, "Not yet")}</small>
                </td>
                <td>
                  {scan.completedSources} / {scan.expectedSources} completed
                  <small>
                    {scan.sourcesSucceeded} succeeded · {scan.sourcesFailed} failed
                  </small>
                </td>
                <td>{formatDuration(scan.durationMs)}</td>
                <td>
                  <a className="text-link" href={`/scans/${scan.id}`}>
                    View run
                  </a>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {nextCursor ? (
        <nav className="pagination" aria-label="Scan history pagination">
          <a
            className="button button-secondary"
            href={`/scans?cursor=${encodeURIComponent(nextCursor)}`}
          >
            Next page
          </a>
        </nav>
      ) : null}
    </>
  );
}

export default async function ScansPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  await requireAdmin();
  let cursor: string | undefined;
  try {
    cursor = parseHistorySearchParams("scans", await searchParams);
  } catch (error) {
    if (!(error instanceof DashboardValidationError)) throw error;
    return (
      <div className="page-stack">
        <header className="page-header">
          <div>
            <p className="eyebrow">Operations history</p>
            <h1>Scan history</h1>
            <p>Inspect logical runs and their source-level outcomes.</p>
          </div>
        </header>
        <p className="form-error-summary" role="alert">
          The requested history page is invalid.
        </p>
        <ScanTable scans={[]} nextCursor={null} />
      </div>
    );
  }

  const scans = await readScanRuns(cursor);
  return (
    <div className="page-stack">
      <header className="page-header">
        <div>
          <p className="eyebrow">Operations history</p>
          <h1>Scan history</h1>
          <p>Inspect lightweight and browser run timing, completeness, and durable outcomes.</p>
        </div>
      </header>
      <ScanTable scans={scans.items} nextCursor={scans.nextCursor} />
    </div>
  );
}
