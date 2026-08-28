import type { DiagnosticView } from "../src/server/queries/dashboard";

function diagnosticLabel(value: string): string {
  return value.replaceAll("_", " ");
}

export function DiagnosticList({
  diagnostics,
  diagnosticsTruncated = false,
  emptyMessage,
}: {
  diagnostics: DiagnosticView[];
  diagnosticsTruncated?: boolean;
  emptyMessage: string;
}) {
  const valid = diagnostics
    .filter(
      (diagnostic) =>
        typeof diagnostic?.category === "string" && typeof diagnostic?.message === "string",
    )
    .slice(0, 100);
  const truncationNotice = diagnosticsTruncated ? (
    <p className="bounded-notice" role="note">
      Additional diagnostic entries were omitted; only the first 100 are shown.
    </p>
  ) : null;
  if (valid.length === 0) {
    return (
      <>
        <p className="empty-copy">{emptyMessage}</p>
        {truncationNotice}
      </>
    );
  }
  return (
    <>
      <ul className="diagnostic-list">
        {valid.map((diagnostic, index) => (
          <li key={`${diagnostic.category}-${index}`}>
            <strong>{diagnosticLabel(diagnostic.category).slice(0, 80)}:</strong>{" "}
            <span>{diagnostic.message.slice(0, 500)}</span>
          </li>
        ))}
      </ul>
      {truncationNotice}
    </>
  );
}
