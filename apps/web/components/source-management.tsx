"use client";

import type { SourceStatus } from "@job-monitor/db";
import { useActionState } from "react";
import type { SourceActionState } from "../src/server/source-actions";

export type SourceManagementAction = (
  previous: SourceActionState,
  data: FormData,
) => Promise<SourceActionState>;

const initialState: SourceActionState = {
  status: "idle",
  fieldErrors: {},
  formError: null,
  message: null,
  sourceId: null,
};

function ActionFeedback({ state }: { state: SourceActionState }) {
  if (state.status === "error") {
    return (
      <div className="form-summary form-summary-error" role="alert">
        <strong>{state.formError ?? "The source action could not be completed."}</strong>
      </div>
    );
  }
  if (state.status === "success") {
    return (
      <div className="form-summary form-summary-success" role="status">
        <strong>{state.message}</strong>
      </div>
    );
  }
  return null;
}

function SourceIdentifier({ sourceId }: { sourceId: string }) {
  return <input type="hidden" name="sourceId" value={sourceId} />;
}

export function SourceManagement({
  source,
  reclassifyAction,
  pauseAction,
  archiveAction,
  scanNowAction,
}: {
  source: {
    id: string;
    adapterType: string;
    runtime: "vercel" | "github_actions";
    adapterConfig: Record<string, unknown>;
    status: SourceStatus;
    active: boolean;
  };
  reclassifyAction: SourceManagementAction;
  pauseAction: SourceManagementAction;
  archiveAction: SourceManagementAction;
  scanNowAction: SourceManagementAction;
}) {
  const [overrideState, overrideFormAction, overridePending] = useActionState(
    reclassifyAction,
    initialState,
  );
  const [resetState, resetFormAction, resetPending] = useActionState(
    reclassifyAction,
    initialState,
  );
  const [pauseState, pauseFormAction, pausePending] = useActionState(pauseAction, initialState);
  const [archiveState, archiveFormAction, archivePending] = useActionState(
    archiveAction,
    initialState,
  );
  const [scanState, scanFormAction, scanPending] = useActionState(scanNowAction, initialState);
  const classificationFormKey = JSON.stringify([
    source.adapterType,
    source.runtime,
    source.adapterConfig,
  ]);
  const eligibleLightweight =
    source.active &&
    source.runtime === "vercel" &&
    (source.status === "healthy" || source.status === "warning" || source.status === "failing");

  return (
    <div className="management-stack">
      <section className="management-card" aria-labelledby="manual-classification-heading">
        <div className="section-heading compact-heading">
          <div>
            <p className="eyebrow">Classification control</p>
            <h2 id="manual-classification-heading">Manual classification</h2>
          </div>
        </div>
        <p>
          Override a mistaken detection. Adapter configuration is validated before anything is
          saved, and existing scan history is never rewritten.
        </p>
        <form
          key={classificationFormKey}
          className="management-form"
          action={overrideFormAction}
          aria-labelledby="manual-classification-heading"
          noValidate
        >
          <SourceIdentifier sourceId={source.id} />
          <input type="hidden" name="intent" value="override" />
          <ActionFeedback state={overrideState} />
          <div className="form-grid">
            <div className="field-group">
              <label htmlFor="adapterType">Effective adapter</label>
              <select
                id="adapterType"
                name="adapterType"
                defaultValue={source.adapterType}
                aria-invalid={Boolean(overrideState.fieldErrors.adapterType)}
                aria-describedby={
                  overrideState.fieldErrors.adapterType
                    ? "adapterType-error"
                    : "adapterType-description"
                }
              >
                <option value="unsupported" disabled>
                  Unsupported — choose an override
                </option>
                <option value="greenhouse">Greenhouse</option>
                <option value="lever">Lever</option>
                <option value="ashby">Ashby</option>
                <option value="static-html">Static HTML</option>
                <option value="playwright">Playwright</option>
              </select>
              <p className="field-description" id="adapterType-description">
                Unsupported cannot be selected as an effective override.
              </p>
              {overrideState.fieldErrors.adapterType ? (
                <p className="field-error" id="adapterType-error">
                  {overrideState.fieldErrors.adapterType}
                </p>
              ) : null}
            </div>
            <div className="field-group">
              <label htmlFor="runtime">Effective runtime</label>
              <select
                id="runtime"
                name="runtime"
                defaultValue={source.runtime}
                aria-invalid={Boolean(overrideState.fieldErrors.runtime)}
                aria-describedby={
                  overrideState.fieldErrors.runtime ? "runtime-error" : "runtime-description"
                }
              >
                <option value="vercel">Vercel</option>
                <option value="github_actions">GitHub Actions</option>
              </select>
              <p className="field-description" id="runtime-description">
                ATS and static HTML sources use Vercel; Playwright uses GitHub Actions.
              </p>
              {overrideState.fieldErrors.runtime ? (
                <p className="field-error" id="runtime-error">
                  {overrideState.fieldErrors.runtime}
                </p>
              ) : null}
            </div>
            <div className="field-group full-field">
              <label htmlFor="adapterConfig">Adapter configuration (JSON)</label>
              <textarea
                id="adapterConfig"
                name="adapterConfig"
                rows={8}
                spellCheck={false}
                defaultValue={JSON.stringify(source.adapterConfig, null, 2)}
                aria-invalid={Boolean(overrideState.fieldErrors.adapterConfig)}
                aria-describedby={
                  overrideState.fieldErrors.adapterConfig
                    ? "adapterConfig-error"
                    : "adapterConfig-description"
                }
              />
              <p className="field-description" id="adapterConfig-description">
                Enter only the adapter identity or selector fields required for this source. Never
                enter credentials.
              </p>
              {overrideState.fieldErrors.adapterConfig ? (
                <p className="field-error" id="adapterConfig-error">
                  {overrideState.fieldErrors.adapterConfig}
                </p>
              ) : null}
            </div>
          </div>
          <button className="button" type="submit" disabled={overridePending}>
            {overridePending ? "Saving…" : "Save manual classification"}
          </button>
        </form>

        <form className="reset-form" action={resetFormAction}>
          <SourceIdentifier sourceId={source.id} />
          <input type="hidden" name="intent" value="reset" />
          <ActionFeedback state={resetState} />
          <button className="button secondary-button" type="submit" disabled={resetPending}>
            {resetPending ? "Detecting…" : "Reset to detected values"}
          </button>
          <p>Runs safe detection again and clears both manual override fields.</p>
        </form>
      </section>

      <section className="management-card" aria-labelledby="source-operations-heading">
        <div className="section-heading compact-heading">
          <div>
            <p className="eyebrow">Operations</p>
            <h2 id="source-operations-heading">Source controls</h2>
          </div>
        </div>
        <div className="operation-list">
          {eligibleLightweight ? (
            <form action={scanFormAction} aria-label="Run lightweight source scan">
              <SourceIdentifier sourceId={source.id} />
              <div>
                <h3>Manual lightweight scan</h3>
                <p>Run the production lightweight scanner for this source only.</p>
              </div>
              <ActionFeedback state={scanState} />
              <button className="button" type="submit" disabled={scanPending}>
                {scanPending ? "Scanning…" : "Scan now"}
              </button>
            </form>
          ) : null}

          {source.active ? (
            <form action={pauseFormAction} aria-label="Pause source monitoring">
              <SourceIdentifier sourceId={source.id} />
              <div>
                <h3>Pause monitoring</h3>
                <p>Exclude this source from scheduled scans until its classification is reset.</p>
              </div>
              <ActionFeedback state={pauseState} />
              <button className="button secondary-button" type="submit" disabled={pausePending}>
                {pausePending ? "Pausing…" : "Pause source"}
              </button>
            </form>
          ) : (
            <div className="operation-note">
              <h3>Monitoring inactive</h3>
              <p>Reset detection to reclassify the source before making it active again.</p>
            </div>
          )}

          <form action={archiveFormAction} aria-label="Archive source">
            <SourceIdentifier sourceId={source.id} />
            <div>
              <h3>Archive source</h3>
              <p>Remove it from active views while retaining every scan and job record.</p>
            </div>
            <ActionFeedback state={archiveState} />
            <label className="confirmation-control">
              <input
                type="checkbox"
                name="confirmation"
                value="archive"
                required
                aria-invalid={Boolean(archiveState.fieldErrors.confirmation)}
                aria-describedby={
                  archiveState.fieldErrors.confirmation ? "archive-confirmation-error" : undefined
                }
              />
              Archive this source and preserve its history
            </label>
            {archiveState.fieldErrors.confirmation ? (
              <p className="field-error" id="archive-confirmation-error">
                {archiveState.fieldErrors.confirmation}
              </p>
            ) : null}
            <button className="button danger-button" type="submit" disabled={archivePending}>
              {archivePending ? "Archiving…" : "Archive source"}
            </button>
          </form>
        </div>
      </section>
    </div>
  );
}
