import { sanitizeDescriptionHtml } from "@job-monitor/core";

function safeItems(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .slice(0, 50)
    .map((item) => item.trim().slice(0, 500));
}

function confidenceLabel(value: "high" | "medium" | "low" | null): string {
  if (value === null) return "Not recorded";
  return `${value.charAt(0).toUpperCase()}${value.slice(1)} confidence`;
}

function RequirementGroup({
  heading,
  items,
  empty,
}: {
  heading: string;
  items: string[];
  empty: string;
}) {
  return (
    <section className="qualification-group">
      <h3>{heading}</h3>
      {items.length > 0 ? (
        <ul>
          {items.map((item, index) => (
            <li key={`${index}-${item}`}>{item}</li>
          ))}
        </ul>
      ) : (
        <p className="empty-copy">{empty}</p>
      )}
    </section>
  );
}

export function QualificationSection({
  minimumRequirements,
  preferredQualifications,
  confidence,
}: {
  minimumRequirements: unknown;
  preferredQualifications: unknown;
  confidence: "high" | "medium" | "low" | null;
}) {
  const minimum = safeItems(minimumRequirements);
  const preferred = safeItems(preferredQualifications);
  return (
    <section className="facts-card" aria-labelledby="qualification-heading">
      <div className="section-heading compact-heading">
        <div>
          <p className="eyebrow">Source extraction</p>
          <h2 id="qualification-heading">Qualifications</h2>
        </div>
        <span>{confidenceLabel(confidence)}</span>
      </div>
      {confidence === "low" ? (
        <p className="extraction-warning" role="note">
          Extraction warning: the source did not clearly distinguish qualification groups. Review
          the full description before applying.
        </p>
      ) : null}
      <div className="qualification-grid">
        <RequirementGroup
          heading="Minimum requirements"
          items={minimum}
          empty="No minimum requirements were recorded."
        />
        <RequirementGroup
          heading="Preferred qualifications"
          items={preferred}
          empty="No preferred qualifications were recorded."
        />
      </div>
    </section>
  );
}

export function SafeDescription({ html, textFallback }: { html: string; textFallback: string }) {
  const boundedHtml = typeof html === "string" ? html.slice(0, 100_000) : "";
  const sanitized = sanitizeDescriptionHtml(boundedHtml);
  if (!sanitized) {
    return <p className="normalized-description">{textFallback.slice(0, 50_000)}</p>;
  }
  return (
    <div
      className="normalized-description"
      // The value is sanitized immediately above with the shared core allowlist.
      dangerouslySetInnerHTML={{ __html: sanitized }}
    />
  );
}
