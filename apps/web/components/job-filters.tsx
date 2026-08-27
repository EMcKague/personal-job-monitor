import {
  DASHBOARD_SENIORITIES,
  DASHBOARD_TITLE_FAMILIES,
  type CompanyOptionView,
  type JobFilterValues,
} from "../src/server/queries/dashboard";

function optionLabel(value: string): string {
  return value
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function buildJobsPageHref(values: JobFilterValues, cursor: string | null): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value) params.set(key, value);
  }
  if (cursor) params.set("cursor", cursor);
  const query = params.toString();
  return query ? `/jobs?${query}` : "/jobs";
}

export function JobFilters({
  companies,
  values,
  error,
}: {
  companies: CompanyOptionView[];
  values: JobFilterValues;
  error: string | null;
}) {
  return (
    <section className="filter-card" aria-labelledby="job-filter-heading">
      <div className="section-heading compact-heading">
        <div>
          <p className="eyebrow">Historical search</p>
          <h2 id="job-filter-heading">Filter jobs</h2>
        </div>
        <a className="text-link" href="/jobs">
          Reset filters
        </a>
      </div>
      {error ? (
        <p className="form-error-summary" role="alert">
          {error}
        </p>
      ) : null}
      <form className="job-filter-form" action="/jobs" method="get" aria-label="Filter jobs">
        <div className="field filter-search-field">
          <label htmlFor="job-query">Search jobs</label>
          <input
            id="job-query"
            name="query"
            type="search"
            maxLength={120}
            defaultValue={values.query}
            placeholder="Title, company, source, or description"
          />
        </div>
        <div className="field">
          <label htmlFor="job-company">Company</label>
          <select id="job-company" name="companyId" defaultValue={values.companyId}>
            <option value="">All companies</option>
            {companies.map((company) => (
              <option key={company.id} value={company.id}>
                {company.name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="job-company-kind">Company kind</label>
          <select id="job-company-kind" name="companyKind" defaultValue={values.companyKind}>
            <option value="">All kinds</option>
            <option value="standard">Standard</option>
            <option value="goal">Goal</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="job-active">Activity</label>
          <select id="job-active" name="active" defaultValue={values.active}>
            <option value="">All activity</option>
            <option value="true">Active</option>
            <option value="false">Inactive</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="job-title-family">Title family</label>
          <select id="job-title-family" name="titleFamily" defaultValue={values.titleFamily}>
            <option value="">All title families</option>
            {DASHBOARD_TITLE_FAMILIES.map((family) => (
              <option key={family} value={family}>
                {optionLabel(family)}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="job-seniority">Seniority</label>
          <select id="job-seniority" name="seniority" defaultValue={values.seniority}>
            <option value="">All seniority</option>
            {DASHBOARD_SENIORITIES.map((value) => (
              <option key={value} value={value}>
                {value === "unknown" ? "Not specified" : optionLabel(value)}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="job-from">First seen from</label>
          <input id="job-from" name="from" type="date" defaultValue={values.from} />
        </div>
        <div className="field">
          <label htmlFor="job-to">First seen through</label>
          <input id="job-to" name="to" type="date" defaultValue={values.to} />
        </div>
        <div className="filter-actions">
          <button className="button" type="submit">
            Apply filters
          </button>
        </div>
      </form>
    </section>
  );
}
