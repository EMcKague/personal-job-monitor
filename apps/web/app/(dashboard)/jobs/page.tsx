import { JobFilters, buildJobsPageHref } from "../../../components/job-filters";
import { JobTable } from "../../../components/job-table";
import { requireAdmin } from "../../../src/auth";
import {
  DashboardValidationError,
  EMPTY_JOB_FILTER_VALUES,
  parseJobSearchParams,
} from "../../../src/server/queries/dashboard";
import { readJobsPage } from "../../../src/server/queries/dashboard-runtime";

type SearchParams = Record<string, string | string[] | undefined>;

export default async function JobsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  await requireAdmin();

  let parsed: ReturnType<typeof parseJobSearchParams>;
  try {
    parsed = parseJobSearchParams(await searchParams);
  } catch (error) {
    if (!(error instanceof DashboardValidationError)) throw error;
    return (
      <div className="page-stack">
        <header className="page-header">
          <div>
            <p className="eyebrow">Job history</p>
            <h1>Jobs</h1>
            <p>Search current and inactive job observations without losing historical records.</p>
          </div>
        </header>
        <JobFilters
          companies={[]}
          values={EMPTY_JOB_FILTER_VALUES}
          error="Review the job filters and try again."
        />
        <JobTable jobs={[]} nextHref={null} />
      </div>
    );
  }

  const { jobs, companies } = await readJobsPage(parsed.filters);
  const nextHref = jobs.nextCursor ? buildJobsPageHref(parsed.values, jobs.nextCursor) : null;

  return (
    <div className="page-stack">
      <header className="page-header">
        <div>
          <p className="eyebrow">Job history</p>
          <h1>Jobs</h1>
          <p>
            Search current and inactive observations by title, company, source, or normalized job
            description.
          </p>
        </div>
      </header>
      <JobFilters companies={companies} values={parsed.values} error={null} />
      <JobTable jobs={jobs.items} nextHref={nextHref} />
    </div>
  );
}
