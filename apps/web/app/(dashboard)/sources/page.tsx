import { SourceTable } from "../../../components/source-table";
import { requireAdmin } from "../../../src/auth";
import { readSourceList } from "../../../src/server/queries/dashboard-runtime";

export default async function SourcesPage() {
  await requireAdmin();
  const sources = await readSourceList();

  return (
    <div className="page-stack">
      <header className="page-header">
        <div>
          <p className="eyebrow">Configuration</p>
          <h1>Sources</h1>
          <p>
            Inspect effective classification, recent scan facts, and monitoring status for every
            nonarchived career source.
          </p>
        </div>
        <a className="button" href="/sources/new">
          Add source
        </a>
      </header>
      <SourceTable sources={sources} />
    </div>
  );
}
