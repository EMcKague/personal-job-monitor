"use client";

import { useActionState } from "react";
import type { SourceActionState } from "../src/server/source-actions";
import { HealthBadge } from "./health-badge";

export type SourceFormValues = {
  companyName: string;
  companyKind: "standard" | "goal";
  sourceName: string;
  url: string;
};

export type SourceClassification = {
  detectedAdapter: string;
  detectedRuntime: "vercel" | "github_actions";
  detectionConfidence: "high" | "medium" | "low" | null;
  effectiveAdapter: string;
  effectiveRuntime: "vercel" | "github_actions";
  adapterOverridden: boolean;
  runtimeOverridden: boolean;
  status:
    | "healthy"
    | "warning"
    | "failing"
    | "unsupported"
    | "policy_blocked"
    | "cost_blocked"
    | "paused";
  diagnostics: { category: string; message: string }[];
};

const initialState: SourceActionState = {
  status: "idle",
  fieldErrors: {},
  formError: null,
  message: null,
  sourceId: null,
};

const blankValues: SourceFormValues = {
  companyName: "",
  companyKind: "standard",
  sourceName: "",
  url: "",
};

function fieldDescription(state: SourceActionState, field: string, fallback?: string) {
  return state.fieldErrors[field] ? `${field}-error` : fallback;
}

function ClassificationSummary({ classification }: { classification: SourceClassification }) {
  const overrideText =
    classification.adapterOverridden && classification.runtimeOverridden
      ? "Manual adapter and runtime override"
      : classification.adapterOverridden
        ? "Manual adapter override"
        : classification.runtimeOverridden
          ? "Manual runtime override"
          : "Using freshly detected values";
  return (
    <section className="classification-card" aria-labelledby="classification-heading">
      <div className="section-heading compact-heading">
        <div>
          <p className="eyebrow">Source diagnostics</p>
          <h2 id="classification-heading">Classification</h2>
        </div>
        <HealthBadge status={classification.status} />
      </div>
      <dl className="definition-grid">
        <div>
          <dt>Detected</dt>
          <dd>
            {classification.detectedAdapter} / {classification.detectedRuntime}
          </dd>
        </div>
        <div>
          <dt>Detection confidence</dt>
          <dd>
            {classification.detectionConfidence === null
              ? "Not recorded"
              : `${classification.detectionConfidence.charAt(0).toUpperCase()}${classification.detectionConfidence.slice(1)} confidence`}
          </dd>
        </div>
        <div>
          <dt>Effective</dt>
          <dd>
            {classification.effectiveAdapter} / {classification.effectiveRuntime}
          </dd>
        </div>
        <div>
          <dt>Override state</dt>
          <dd>{overrideText}</dd>
        </div>
      </dl>
      <div className="diagnostic-list">
        <h3>Detection diagnostics</h3>
        {classification.diagnostics.length === 0 ? (
          <p>No detection diagnostics.</p>
        ) : (
          <ul>
            {classification.diagnostics.map((diagnostic, index) => (
              <li key={`${diagnostic.category}-${index}`}>
                <strong>{diagnostic.category.replaceAll("_", " ")}:</strong> {diagnostic.message}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

export function SourceForm({
  action,
  mode = "create",
  sourceId,
  initialValues = blankValues,
  classification,
}: {
  action(previous: SourceActionState, data: FormData): Promise<SourceActionState>;
  mode?: "create" | "edit";
  sourceId?: string;
  initialValues?: SourceFormValues;
  classification?: SourceClassification;
}) {
  const [state, formAction, pending] = useActionState(action, initialState);
  return (
    <div className="source-form-stack">
      {classification ? <ClassificationSummary classification={classification} /> : null}
      <form className="source-form" action={formAction} noValidate>
        {sourceId ? <input type="hidden" name="sourceId" value={sourceId} /> : null}
        {state.status === "error" ? (
          <div className="form-summary form-summary-error" role="alert">
            <strong>{state.formError ?? "The source could not be saved."}</strong>
          </div>
        ) : null}
        {state.status === "success" ? (
          <div className="form-summary form-summary-success" role="status">
            <strong>{state.message}</strong>
            {state.sourceId ? <a href={`/sources/${state.sourceId}`}>View source</a> : null}
          </div>
        ) : null}

        <div className="form-grid">
          <div className="field-group">
            <label htmlFor="companyName">Company name</label>
            <input
              id="companyName"
              name="companyName"
              defaultValue={initialValues.companyName}
              autoComplete="organization"
              aria-invalid={Boolean(state.fieldErrors.companyName)}
              aria-describedby={fieldDescription(state, "companyName")}
            />
            {state.fieldErrors.companyName ? (
              <p className="field-error" id="companyName-error">
                {state.fieldErrors.companyName}
              </p>
            ) : null}
          </div>

          <div className="field-group">
            <label htmlFor="companyKind">Company kind</label>
            <select
              id="companyKind"
              name="companyKind"
              defaultValue={initialValues.companyKind}
              aria-invalid={Boolean(state.fieldErrors.companyKind)}
              aria-describedby={fieldDescription(state, "companyKind", "companyKind-description")}
            >
              <option value="standard">Standard — immediate matches</option>
              <option value="goal">Goal — daily digest only</option>
            </select>
            <p className="field-description" id="companyKind-description">
              Goal companies collect jobs without immediate alerts.
            </p>
            {state.fieldErrors.companyKind ? (
              <p className="field-error" id="companyKind-error">
                {state.fieldErrors.companyKind}
              </p>
            ) : null}
          </div>

          <div className="field-group">
            <label htmlFor="sourceName">Source name</label>
            <input
              id="sourceName"
              name="sourceName"
              defaultValue={initialValues.sourceName}
              aria-invalid={Boolean(state.fieldErrors.sourceName)}
              aria-describedby={fieldDescription(state, "sourceName")}
            />
            {state.fieldErrors.sourceName ? (
              <p className="field-error" id="sourceName-error">
                {state.fieldErrors.sourceName}
              </p>
            ) : null}
          </div>

          <div className="field-group full-field">
            <label htmlFor="url">Career URL</label>
            <input
              id="url"
              name="url"
              type="url"
              inputMode="url"
              defaultValue={initialValues.url}
              placeholder="https://company.example/careers"
              aria-invalid={Boolean(state.fieldErrors.url)}
              aria-describedby={fieldDescription(state, "url", "url-description")}
            />
            <p className="field-description" id="url-description">
              Public HTTPS only. The destination is checked before detection or storage.
            </p>
            {state.fieldErrors.url ? (
              <p className="field-error" id="url-error">
                {state.fieldErrors.url}
              </p>
            ) : null}
          </div>
        </div>

        <div className="form-actions">
          <button className="button" type="submit" disabled={pending}>
            {pending ? "Saving…" : mode === "create" ? "Add source" : "Save changes"}
          </button>
          <a className="text-link" href="/sources">
            Cancel
          </a>
        </div>
      </form>
    </div>
  );
}
