import { z } from "zod";
import { notFound } from "next/navigation";
import { BrowserScanInstructions } from "../../../../components/browser-scan-instructions";
import { HealthBadge } from "../../../../components/health-badge";
import { SourceForm } from "../../../../components/source-form";
import { SourceManagement } from "../../../../components/source-management";
import { formatDenverTimestamp, formatDuration } from "../../../../src/dashboard-format";
import { requireAdmin } from "../../../../src/auth";
import { readSourceDetail } from "../../../../src/server/queries/dashboard-runtime";
import {
  archiveSourceAction,
  pauseSourceAction,
  reclassifySourceAction,
  scanSourceNowAction,
  updateSourceAction,
} from "../actions";

function diagnosticLabel(value: string): string {
  return value.replaceAll("_", " ");
}

export default async function SourceDetailPage({
  params,
}: {
  params: Promise<{ sourceId: string }>;
}) {
  await requireAdmin();
  const sourceId = z.uuid().safeParse((await params).sourceId);
  if (!sourceId.success) notFound();
  const source = await readSourceDetail(sourceId.data);
  if (!source) notFound();

  return (
    <div className="page-stack narrow-page">
      <header className="page-header source-detail-header">
        <div>
          <p className="eyebrow">Source detail</p>
          <h1>{source.companyName}</h1>
          <p>
            {source.sourceName} · <a href={source.url}>{source.url}</a>
          </p>
        </div>
        <HealthBadge status={source.status} />
      </header>

      <section className="facts-card" aria-labelledby="health-facts-heading">
        <div className="section-heading compact-heading">
          <div>
            <p className="eyebrow">Latest activity</p>
            <h2 id="health-facts-heading">Health and scan facts</h2>
          </div>
          <span>{source.active ? "Active" : "Inactive"}</span>
        </div>
        <dl className="definition-grid">
          <div>
            <dt>Last attempt</dt>
            <dd>{formatDenverTimestamp(source.lastAttemptedAt, "Never")}</dd>
          </div>
          <div>
            <dt>Last success</dt>
            <dd>{formatDenverTimestamp(source.lastSucceededAt, "Never")}</dd>
          </div>
          <div>
            <dt>Last match</dt>
            <dd>{formatDenverTimestamp(source.lastMatchAt, "Never")}</dd>
          </div>
          <div>
            <dt>Latest scan finished</dt>
            <dd>{formatDenverTimestamp(source.latestScanFinishedAt, "Never")}</dd>
          </div>
          <div>
            <dt>Latest scan status</dt>
            <dd>
              {source.latestScanStatus ? (
                <HealthBadge status={source.latestScanStatus} />
              ) : (
                "Not available"
              )}
            </dd>
          </div>
          <div>
            <dt>Latest duration</dt>
            <dd>{formatDuration(source.latestDurationMs)}</dd>
          </div>
          <div>
            <dt>Observed jobs</dt>
            <dd>{source.latestObservedCount ?? "Not available"}</dd>
          </div>
          <div>
            <dt>Consecutive failures</dt>
            <dd>{source.consecutiveFailures}</dd>
          </div>
          <div>
            <dt>Budget failures</dt>
            <dd>{source.consecutiveBudgetFailures}</dd>
          </div>
        </dl>
        <div className="diagnostic-list">
          <h3>Latest scan diagnostics</h3>
          {source.latestScanDiagnostics.length === 0 ? (
            <p>No scan diagnostics.</p>
          ) : (
            <ul>
              {source.latestScanDiagnostics.map((diagnostic, index) => (
                <li key={`${diagnostic.category}-${index}`}>
                  <strong>{diagnosticLabel(diagnostic.category)}:</strong> {diagnostic.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      <SourceForm
        action={updateSourceAction}
        mode="edit"
        sourceId={source.id}
        initialValues={{
          companyName: source.companyName,
          companyKind: source.companyKind,
          sourceName: source.sourceName,
          url: source.url,
        }}
        classification={{
          detectedAdapter: source.detectedAdapterType,
          detectedRuntime: source.detectedRuntime,
          detectionConfidence: source.detectionConfidence,
          effectiveAdapter: source.adapterType,
          effectiveRuntime: source.runtime,
          adapterOverridden: source.adapterOverrideType !== null,
          runtimeOverridden: source.runtimeOverride !== null,
          status: source.status,
          diagnostics: source.classificationDiagnostics,
        }}
      />

      {source.runtime === "github_actions" ? (
        <BrowserScanInstructions
          sourceId={source.id}
          repositoryOwner={process.env.VERCEL_GIT_REPO_OWNER}
          repositorySlug={process.env.VERCEL_GIT_REPO_SLUG}
        />
      ) : null}

      <SourceManagement
        source={{
          id: source.id,
          adapterType: source.adapterType,
          runtime: source.runtime,
          adapterConfig: source.adapterConfig,
          status: source.status,
          active: source.active,
        }}
        reclassifyAction={reclassifySourceAction}
        pauseAction={pauseSourceAction}
        archiveAction={archiveSourceAction}
        scanNowAction={scanSourceNowAction}
      />
    </div>
  );
}
