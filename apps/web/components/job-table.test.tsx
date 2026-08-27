// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CompanyOptionView,
  DashboardJobView,
  JobFilterValues,
} from "../src/server/queries/dashboard";
import { DiagnosticList } from "./diagnostic-list";
import { buildJobsPageHref, JobFilters } from "./job-filters";
import { JobTable } from "./job-table";
import { QualificationSection, SafeDescription } from "./qualification-section";

const JOB_ID = "00000000-0000-4000-8000-000000000001";
const COMPANY_ID = "00000000-0000-4000-8000-000000000002";

afterEach(cleanup);

function job(overrides: Partial<DashboardJobView> = {}): DashboardJobView {
  return {
    id: JOB_ID,
    companyId: COMPANY_ID,
    companyName: "Acme",
    companyKind: "standard",
    sourceId: "00000000-0000-4000-8000-000000000003",
    sourceName: "Acme careers",
    title: "Software Engineer II",
    titleFamily: "software-engineer",
    seniority: "mid",
    matchCategory: "apply_now",
    matchReasons: ["included:software-engineer"],
    locations: ["Denver, CO"],
    remoteStatus: "hybrid",
    applicationUrl: "https://careers.example.com/jobs/1",
    active: true,
    firstSeenAt: new Date("2026-08-20T12:00:00.000Z"),
    lastSeenAt: new Date("2026-08-26T12:00:00.000Z"),
    inactiveAt: null,
    ...overrides,
  };
}

const values: JobFilterValues = {
  query: "platform 100%",
  companyId: COMPANY_ID,
  companyKind: "standard",
  active: "false",
  titleFamily: "software-engineer",
  seniority: "senior",
  from: "2026-08-01",
  to: "2026-08-27",
};

const companies: CompanyOptionView[] = [{ id: COMPANY_ID, name: "Acme" }];

describe("job filters", () => {
  it("renders an accessible GET form whose validated values round-trip and reset cleanly", () => {
    render(<JobFilters companies={companies} values={values} error={null} />);

    const form = screen.getByRole("form", { name: "Filter jobs" });
    expect(form).toHaveAttribute("method", "get");
    expect(form).toHaveAttribute("action", "/jobs");
    expect(screen.getByRole("searchbox", { name: "Search jobs" })).toHaveValue("platform 100%");
    expect(screen.getByRole("combobox", { name: "Company" })).toHaveValue(COMPANY_ID);
    expect(screen.getByRole("combobox", { name: "Company kind" })).toHaveValue("standard");
    expect(screen.getByRole("combobox", { name: "Activity" })).toHaveValue("false");
    expect(screen.getByRole("combobox", { name: "Title family" })).toHaveValue("software-engineer");
    expect(screen.getByRole("combobox", { name: "Seniority" })).toHaveValue("senior");
    expect(screen.getByLabelText("First seen from")).toHaveValue("2026-08-01");
    expect(screen.getByLabelText("First seen through")).toHaveValue("2026-08-27");
    expect(screen.getByRole("button", { name: "Apply filters" })).toBeVisible();
    expect(screen.getByRole("link", { name: "Reset filters" })).toHaveAttribute("href", "/jobs");
  });

  it("renders a stable validation state without losing the bounded submitted values", () => {
    render(
      <JobFilters
        companies={[]}
        values={{ ...values, query: "x".repeat(120) }}
        error="Review the job filters and try again."
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent("Review the job filters and try again.");
    expect(screen.getByRole("searchbox", { name: "Search jobs" })).toHaveValue("x".repeat(120));
  });

  it("preserves validated filters and replaces only the pagination cursor", () => {
    const href = buildJobsPageHref(values, "cursor-v1");
    const url = new URL(href, "https://dashboard.example.com");

    expect(url.pathname).toBe("/jobs");
    expect(Object.fromEntries(url.searchParams.entries())).toEqual({
      query: "platform 100%",
      companyId: COMPANY_ID,
      companyKind: "standard",
      active: "false",
      titleFamily: "software-engineer",
      seniority: "senior",
      from: "2026-08-01",
      to: "2026-08-27",
      cursor: "cursor-v1",
    });
    expect(url.searchParams.getAll("cursor")).toEqual(["cursor-v1"]);
    expect(buildJobsPageHref({ ...values, query: "", companyId: "" }, null)).not.toContain(
      "query=",
    );
  });
});

describe("job table", () => {
  it("shows every required row fact, including location and a human label for unknown seniority", () => {
    render(
      <JobTable
        jobs={[
          job({
            seniority: "unknown",
            locations: [],
            companyKind: "goal",
            matchCategory: "goal",
          }),
        ]}
        nextHref={null}
      />,
    );

    const table = screen.getByRole("table", { name: "Job history" });
    for (const heading of [
      "Company and title",
      "Location",
      "Match",
      "Seniority",
      "Status",
      "First seen",
      "Last seen",
      "Details",
    ]) {
      expect(within(table).getByRole("columnheader", { name: heading })).toBeVisible();
    }
    expect(within(table).getByText("Acme")).toBeVisible();
    expect(within(table).getByText("Software Engineer II")).toBeVisible();
    expect(within(table).getByText("Not provided")).toBeVisible();
    expect(within(table).getByText("Goal company")).toBeVisible();
    expect(within(table).getByText("Not specified")).toBeVisible();
    expect(within(table).getByText("Active")).toBeVisible();
    expect(within(table).getByRole("link", { name: "View Software Engineer II" })).toHaveAttribute(
      "href",
      `/jobs/${JOB_ID}`,
    );
    expect(screen.getByLabelText("Scrollable job history table")).toHaveAttribute("tabindex", "0");
  });

  it("keeps an exclusion authoritative when the company is also a goal company", () => {
    render(
      <JobTable jobs={[job({ companyKind: "goal", matchCategory: "excluded" })]} nextHref={null} />,
    );

    const table = screen.getByRole("table", { name: "Job history" });
    expect(within(table).getByText("Excluded")).toBeVisible();
    expect(within(table).queryByText("Goal company")).not.toBeInTheDocument();
  });

  it("shows inactive last-seen/inactive dates and allows only safe external application links", () => {
    render(
      <JobTable
        jobs={[
          job({
            active: false,
            inactiveAt: new Date("2026-08-27T12:00:00.000Z"),
            applicationUrl: "https://careers.example.com/jobs/1",
          }),
          job({
            id: "00000000-0000-4000-8000-000000000004",
            title: "Unsafe historical link",
            applicationUrl: "http://unsafe.example.com",
          }),
        ]}
        nextHref={null}
      />,
    );

    expect(screen.getByText("Inactive")).toBeVisible();
    expect(screen.getByText(/Inactive Aug 27, 2026/)).toBeVisible();
    expect(screen.getAllByText(/Last seen Aug 26, 2026/)).not.toHaveLength(0);
    const apply = screen.getByRole("link", { name: "Apply for Software Engineer II" });
    expect(apply).toHaveAttribute("href", "https://careers.example.com/jobs/1");
    expect(apply).toHaveAttribute("target", "_blank");
    expect(apply).toHaveAttribute("rel", "noreferrer noopener");
    expect(
      screen.queryByRole("link", { name: "Apply for Unsafe historical link" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Application link unavailable")).toBeVisible();
  });

  it("renders a useful empty state and a pagination link supplied from validated filters", () => {
    const view = render(<JobTable jobs={[]} nextHref={null} />);
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.getByText("No jobs match these filters.")).toBeVisible();

    view.rerender(<JobTable jobs={[job()]} nextHref="/jobs?query=platform&cursor=next" />);
    expect(screen.getByRole("link", { name: "Next page" })).toHaveAttribute(
      "href",
      "/jobs?query=platform&cursor=next",
    );
  });

  it("falls back when malformed historical location data reaches the render boundary", () => {
    render(
      <JobTable
        jobs={[job({ locations: [42 as never, { secret: true } as never] })]}
        nextHref={null}
      />,
    );
    expect(screen.getByText("Not provided")).toBeVisible();
    expect(document.body.textContent).not.toContain("secret");
  });
});

describe("qualification and description sections", () => {
  it("keeps minimum and preferred groups separate in every state", () => {
    render(
      <QualificationSection
        minimumRequirements={["Three years of TypeScript"]}
        preferredQualifications={[]}
        confidence="high"
      />,
    );

    const minimum = screen.getByRole("heading", { name: "Minimum requirements" });
    const preferred = screen.getByRole("heading", { name: "Preferred qualifications" });
    expect(minimum).toBeVisible();
    expect(preferred).toBeVisible();
    expect(screen.getByText("Three years of TypeScript")).toBeVisible();
    expect(screen.getByText("No preferred qualifications were recorded.")).toBeVisible();
    expect(screen.getByText("High confidence")).toBeVisible();
  });

  it("warns only for low extraction confidence and labels a null confidence as not recorded", () => {
    const view = render(
      <QualificationSection
        minimumRequirements={[]}
        preferredQualifications={[]}
        confidence="low"
      />,
    );
    expect(screen.getByRole("note")).toHaveTextContent(/extraction warning/i);

    view.rerender(
      <QualificationSection
        minimumRequirements={[]}
        preferredQualifications={[]}
        confidence={null}
      />,
    );
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
    expect(screen.getByText("Not recorded")).toBeVisible();
  });

  it("drops malformed requirement values instead of stringifying historical objects", () => {
    render(
      <QualificationSection
        minimumRequirements={[{ secret: "do not render" } as never]}
        preferredQualifications={["Valid preference", 42 as never]}
        confidence={null}
      />,
    );
    expect(screen.getByText("No minimum requirements were recorded.")).toBeVisible();
    expect(screen.getByText("Valid preference")).toBeVisible();
    expect(document.body.textContent).not.toContain("secret");
  });

  it("re-sanitizes hostile stored HTML with the exact core policy before rendering", () => {
    const { container } = render(
      <SafeDescription
        html={`
          <div style="color:red" onclick="steal()"><p>Build <strong>safe</strong> things.</p></div>
          <img src="x" onerror="steal()"><script>steal()</script>
          <a href="javascript:steal()" style="color:red">Bad</a>
          <a href="http://unsafe.example.com">HTTP</a>
          <a href="https://safe.example.com" onclick="steal()">Safe</a>
        `}
        textFallback="Fallback description"
      />,
    );

    expect(container.textContent).toContain("Build safe things.");
    expect(screen.getByRole("link", { name: "Safe" })).toHaveAttribute(
      "href",
      "https://safe.example.com",
    );
    expect(screen.queryByRole("link", { name: "Bad" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "HTTP" })).not.toBeInTheDocument();
    expect(container.querySelector(".normalized-description")?.innerHTML).not.toMatch(
      /script|onerror|onclick|style=|javascript:|<img/i,
    );
  });

  it("uses plain text when no safe normalized HTML remains", () => {
    render(<SafeDescription html="<script>steal()</script>" textFallback="Plain safe fallback" />);
    expect(screen.getByText("Plain safe fallback")).toBeVisible();
  });
});

describe("diagnostic list", () => {
  it("renders category and message as text and has a useful empty state", () => {
    const view = render(
      <DiagnosticList
        diagnostics={[{ category: "pagination_incomplete", message: "Stopped after page 2." }]}
        emptyMessage="No diagnostics recorded."
      />,
    );
    expect(screen.getByText("pagination incomplete:")).toBeVisible();
    expect(screen.getByText("Stopped after page 2.")).toBeVisible();

    view.rerender(<DiagnosticList diagnostics={[]} emptyMessage="No diagnostics recorded." />);
    expect(screen.getByText("No diagnostics recorded.")).toBeVisible();
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
  });

  it("uses neutral wording when the unseen diagnostic tail may be malformed", () => {
    render(
      <DiagnosticList
        diagnostics={[{ category: "pagination_incomplete", message: "Visible warning" }]}
        diagnosticsTruncated
        emptyMessage="No diagnostics recorded."
      />,
    );

    expect(screen.getByText("Visible warning")).toBeVisible();
    expect(screen.getByRole("note")).toHaveTextContent(
      "Additional diagnostic entries were omitted; only the first 100 are shown.",
    );
  });
});
