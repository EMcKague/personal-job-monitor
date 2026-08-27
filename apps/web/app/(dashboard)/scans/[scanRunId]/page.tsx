import { notFound } from "next/navigation";
import { z } from "zod";
import { DiagnosticList } from "../../../../components/diagnostic-list";
import { HealthBadge } from "../../../../components/health-badge";
import { formatDenverTimestamp, formatDuration } from "../../../../src/dashboard-format";
import { requireAdmin } from "../../../../src/auth";
import { readScanRunDetail } from "../../../../src/server/queries/dashboard-runtime";

function titleCase(value: string): string {
  return value.replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export default async function ScanDetailPage({
  params,
}: {
  params: Promise<{ scanRunId: string }>;
}) {
  await requireAdmin();
  const parsedId = z.uuid().safeParse((await params).scanRunId);
  if (!parsedId.success) notFound();
  const scan = await readScanRunDetail(parsedId.data);
  if (!scan) notFound();

  return (
    <div className="page-stack">
      <header className="page-header">
        <div>
          <p className="eyebrow">Scan detail</p>
          <h1>{titleCase(scan.runtime)} scan</h1>
          <p>
            {titleCase(scan.trigger)} · {scan.slot ?? "No schedule slot"} ·{" "}
            {formatDenverTimestamp(scan.startedAt)}
          </p>
        </div>
        <span className={`operation-state operation-${scan.status}`}>{titleCase(scan.status)}</span>
      </header>

      <section className="facts-card" aria-labelledby="scan-facts-heading">
        <h2 id="scan-facts-heading">Run facts</h2>
        <dl className="definition-grid">
          <div>
            <dt>Runtime</dt>
            <dd>{titleCase(scan.runtime)}</dd>
          </div>
          <div>
            <dt>Trigger</dt>
            <dd>{titleCase(scan.trigger)}</dd>
          </div>
          <div>
            <dt>Slot</dt>
            <dd>{scan.slot ?? "Not recorded"}</dd>
          </div>
          <div>
            <dt>Local date</dt>
            <dd>{scan.localDate ?? "Not recorded"}</dd>
          </div>
          <div>
            <dt>Status</dt>
            <dd>{titleCase(scan.status)}</dd>
          </div>
          <div>
            <dt>Started</dt>
            <dd>{formatDenverTimestamp(scan.startedAt)}</dd>
          </div>
          <div>
            <dt>Finished</dt>
            <dd>{formatDenverTimestamp(scan.finishedAt, "Not finished")}</dd>
          </div>
          <div>
            <dt>Duration</dt>
            <dd>{formatDuration(scan.durationMs)}</dd>
          </div>
          <div>
            <dt>Expected sources</dt>
            <dd>{scan.expectedSources}</dd>
          </div>
          <div>
            <dt>Completed outcomes</dt>
            <dd>{scan.completedSources}</dd>
          </div>
          <div>
            <dt>Succeeded</dt>
            <dd>{scan.sourcesSucceeded}</dd>
          </div>
          <div>
            <dt>Failed</dt>
            <dd>{scan.sourcesFailed}</dd>
          </div>
          <div>
            <dt>Missing outcomes</dt>
            <dd>{scan.missingOutcomeCount}</dd>
          </div>
        </dl>
      </section>

      {scan.outcomes.length === 0 ? (
        <section className="empty-state" aria-labelledby="empty-outcomes-heading">
          <h2 id="empty-outcomes-heading">No source outcomes were recorded.</h2>
          <p>
            {scan.missingOutcomeCount > 0
              ? `${scan.missingOutcomeCount} expected outcome${scan.missingOutcomeCount === 1 ? " is" : "s are"} missing.`
              : "This run did not expect any sources."}
          </p>
        </section>
      ) : (
        <div className="table-scroll" tabIndex={0} aria-label="Scrollable source outcome table">
          <table className="operations-table source-outcome-table">
            <caption>Source outcomes for this scan</caption>
            <thead>
              <tr>
                <th scope="col">Company and source</th>
                <th scope="col">Adapter</th>
                <th scope="col">Status</th>
                <th scope="col">Completeness</th>
                <th scope="col">Timing</th>
                <th scope="col">Observed</th>
                <th scope="col">Diagnostics</th>
              </tr>
            </thead>
            <tbody>
              {scan.outcomes.map((outcome) => (
                <tr key={outcome.id}>
                  <th scope="row">
                    <a href={`/sources/${outcome.sourceId}`}>{outcome.companyName}</a>
                    <small>{outcome.sourceName}</small>
                  </th>
                  <td>{outcome.adapterType}</td>
                  <td>
                    <HealthBadge status={outcome.status} />
                  </td>
                  <td>{outcome.complete ? "Complete" : "Incomplete"}</td>
                  <td>
                    {formatDuration(outcome.durationMs)}
                    <small>
                      {formatDenverTimestamp(outcome.startedAt)} –{" "}
                      {formatDenverTimestamp(outcome.finishedAt)}
                    </small>
                  </td>
                  <td>{outcome.observedCount}</td>
                  <td>
                    <DiagnosticList
                      diagnostics={outcome.diagnostics}
                      diagnosticsTruncated={outcome.diagnosticsTruncated}
                      emptyMessage="No diagnostics recorded."
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {scan.outcomesTruncated ? (
        <p className="bounded-notice">Only the first 250 source outcomes are shown.</p>
      ) : null}
    </div>
  );
}
