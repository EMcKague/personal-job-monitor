// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { AppNav } from "./app-nav";
import { BrowserScanInstructions, githubWorkflowUrl } from "./browser-scan-instructions";
import { HealthBadge } from "./health-badge";
import { SourceTable, type SourceTableRow } from "./source-table";
import { formatDenverTimestamp } from "../src/dashboard-format";
import { SourceManagement } from "./source-management";
import { StatCard } from "./stat-card";
import type { SourceActionState } from "../src/server/source-actions";

const SOURCE_ID = "00000000-0000-4000-8000-000000000001";

afterEach(cleanup);

function row(overrides: Partial<SourceTableRow> = {}): SourceTableRow {
  return {
    id: SOURCE_ID,
    companyName: "Acme",
    sourceName: "Acme careers",
    url: "https://boards.greenhouse.io/acme",
    adapterType: "greenhouse",
    runtime: "vercel",
    status: "healthy",
    lastAttemptedAt: new Date("2026-08-26T12:00:00.000Z"),
    lastSucceededAt: new Date("2026-08-26T12:00:01.000Z"),
    latestDurationMs: 1_250,
    latestObservedCount: 14,
    lastMatchAt: null,
    ...overrides,
  };
}

describe("dashboard presentation", () => {
  it("renders a compact stat with a labelled value and supporting detail", () => {
    render(<StatCard label="New since last digest" value={12} detail="Apply-now jobs" />);

    expect(screen.getByText("New since last digest")).toBeVisible();
    expect(screen.getByText("12")).toHaveAccessibleName("New since last digest: 12");
    expect(screen.getByText("Apply-now jobs")).toBeVisible();
  });

  it("renders the complete dashboard navigation as a labelled landmark", () => {
    render(<AppNav adminEmail="owner@example.com" />);

    const navigation = screen.getByRole("navigation", { name: "Dashboard" });
    for (const [name, href] of [
      ["Overview", "/"],
      ["Sources", "/sources"],
      ["Jobs", "/jobs"],
      ["Scan history", "/scans"],
      ["Notifications", "/notifications"],
    ] as const) {
      expect(within(navigation).getByRole("link", { name })).toHaveAttribute("href", href);
    }
    expect(screen.getByText("owner@example.com")).toBeVisible();
  });

  it("communicates health with readable status text", () => {
    render(<HealthBadge status="policy_blocked" />);
    expect(screen.getByText("Policy blocked")).toBeVisible();
  });

  it("formats daylight and standard timestamps in America/Denver with abbreviations", () => {
    expect(formatDenverTimestamp(new Date("2026-08-26T12:15:00.000Z"))).toMatch(/MDT$/);
    expect(formatDenverTimestamp(new Date("2026-01-26T13:15:00.000Z"))).toMatch(/MST$/);
    expect(formatDenverTimestamp(null, "Never")).toBe("Never");
  });

  it("renders a captioned source table with every required column and clear null text", () => {
    render(<SourceTable sources={[row()]} />);

    const table = screen.getByRole("table", { name: "Configured career sources" });
    for (const heading of [
      "Company",
      "Career URL",
      "Effective adapter",
      "Effective runtime",
      "Status",
      "Last attempt",
      "Last success",
      "Duration",
      "Observed jobs",
      "Last match",
    ]) {
      expect(within(table).getByRole("columnheader", { name: heading })).toBeVisible();
    }
    expect(within(table).getByRole("link", { name: "Acme" })).toHaveAttribute(
      "href",
      `/sources/${SOURCE_ID}`,
    );
    expect(within(table).getByText("Never")).toBeVisible();
  });

  it("renders a useful source-table empty state instead of an empty grid", () => {
    render(<SourceTable sources={[]} />);
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.getByText("No sources configured yet.")).toBeVisible();
    expect(screen.getByRole("link", { name: "Add your first source" })).toHaveAttribute(
      "href",
      "/sources/new",
    );
  });
});

describe("source management controls", () => {
  const action = async (): Promise<SourceActionState> => ({
    status: "idle",
    fieldErrors: {},
    formError: null,
    message: null,
    sourceId: null,
  });

  it("exposes labelled override fields, reset, pause, and confirmed archive actions", () => {
    render(
      <SourceManagement
        source={{
          id: SOURCE_ID,
          adapterType: "playwright",
          runtime: "github_actions",
          adapterConfig: {
            itemSelector: ".job",
            titleSelector: ".title",
            urlSelector: "a.apply",
          },
          status: "warning",
          active: true,
        }}
        reclassifyAction={action}
        pauseAction={action}
        archiveAction={action}
        scanNowAction={action}
      />,
    );

    expect(screen.getByRole("combobox", { name: "Effective adapter" })).toHaveValue("playwright");
    expect(screen.getByRole("combobox", { name: "Effective runtime" })).toHaveValue(
      "github_actions",
    );
    expect(
      (
        screen.getByRole("textbox", {
          name: "Adapter configuration (JSON)",
        }) as HTMLTextAreaElement
      ).value,
    ).toContain('"itemSelector": ".job"');
    expect(screen.getByRole("button", { name: "Save manual classification" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Reset to detected values" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Pause source" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Scan now" })).not.toBeInTheDocument();
    const confirmation = screen.getByRole("checkbox", { name: /preserve its history/i });
    expect(confirmation).toHaveAttribute("name", "confirmation");
    expect(confirmation).toHaveAttribute("value", "archive");
    expect(screen.getByRole("button", { name: "Archive source" })).toBeVisible();
  });

  it("offers Scan now only to active eligible lightweight sources", () => {
    render(
      <SourceManagement
        source={{
          id: SOURCE_ID,
          adapterType: "static-html",
          runtime: "vercel",
          adapterConfig: {},
          status: "healthy",
          active: true,
        }}
        reclassifyAction={action}
        pauseAction={action}
        archiveAction={action}
        scanNowAction={action}
      />,
    );

    expect(screen.getByRole("button", { name: "Scan now" })).toBeVisible();
  });

  it("replaces stale classification controls after a same-route rerender before saving", async () => {
    const submitted: FormData[] = [];
    const reclassifyAction = async (
      _previous: SourceActionState,
      data: FormData,
    ): Promise<SourceActionState> => {
      submitted.push(data);
      return {
        status: "success",
        fieldErrors: {},
        formError: null,
        message: "Saved",
        sourceId: SOURCE_ID,
      };
    };
    const commonActions = {
      reclassifyAction,
      pauseAction: action,
      archiveAction: action,
      scanNowAction: action,
    };
    const view = render(
      <SourceManagement
        source={{
          id: SOURCE_ID,
          adapterType: "playwright",
          runtime: "github_actions",
          adapterConfig: {
            itemSelector: ".old-job",
            titleSelector: ".old-title",
            urlSelector: "a.old-apply",
          },
          status: "warning",
          active: true,
        }}
        {...commonActions}
      />,
    );

    view.rerender(
      <SourceManagement
        source={{
          id: SOURCE_ID,
          adapterType: "greenhouse",
          runtime: "vercel",
          adapterConfig: { boardToken: "fresh-board" },
          status: "healthy",
          active: true,
        }}
        {...commonActions}
      />,
    );

    expect(screen.getByRole("combobox", { name: "Effective adapter" })).toHaveValue("greenhouse");
    expect(screen.getByRole("combobox", { name: "Effective runtime" })).toHaveValue("vercel");
    expect(screen.getByRole("textbox", { name: "Adapter configuration (JSON)" })).toHaveValue(
      '{\n  "boardToken": "fresh-board"\n}',
    );

    await userEvent.click(screen.getByRole("button", { name: "Save manual classification" }));
    await waitFor(() => expect(submitted).toHaveLength(1));
    expect(Object.fromEntries(submitted[0]!.entries())).toMatchObject({
      adapterType: "greenhouse",
      runtime: "vercel",
      adapterConfig: '{\n  "boardToken": "fresh-board"\n}',
    });
  });

  it("shows an explicit disabled placeholder for an unsupported detected adapter", () => {
    render(
      <SourceManagement
        source={{
          id: SOURCE_ID,
          adapterType: "unsupported",
          runtime: "vercel",
          adapterConfig: {},
          status: "policy_blocked",
          active: false,
        }}
        reclassifyAction={action}
        pauseAction={action}
        archiveAction={action}
        scanNowAction={action}
      />,
    );

    expect(screen.getByRole("combobox", { name: "Effective adapter" })).toHaveValue("unsupported");
    expect(screen.getByRole("option", { name: "Unsupported — choose an override" })).toBeDisabled();
  });
});

describe("manual browser workflow instructions", () => {
  it("constructs a conservative repository workflow link only from safe segments", () => {
    expect(githubWorkflowUrl("openai", "job-monitor_v1")).toBe(
      "https://github.com/openai/job-monitor_v1/actions/workflows/browser-scan.yml",
    );
    expect(githubWorkflowUrl("openai/other", "job-monitor")).toBeNull();
    expect(githubWorkflowUrl("..", "job-monitor")).toBeNull();
    expect(githubWorkflowUrl("openai", "job monitor")).toBeNull();
  });

  it("links safely to browser-scan.yml and tells the owner which UUID to enter", () => {
    render(
      <BrowserScanInstructions
        sourceId={SOURCE_ID}
        repositoryOwner="openai"
        repositorySlug="jobs"
      />,
    );

    expect(screen.getByRole("link", { name: "Open browser scan workflow" })).toHaveAttribute(
      "href",
      "https://github.com/openai/jobs/actions/workflows/browser-scan.yml",
    );
    expect(screen.getByRole("link", { name: "Open browser scan workflow" })).toHaveAttribute(
      "rel",
      "noreferrer noopener",
    );
    expect(screen.getByText(SOURCE_ID)).toBeVisible();
    expect(screen.getByText(/enter this source UUID/i)).toBeVisible();
  });

  it("falls back to copyable UUID and manual navigation without a broken link", () => {
    render(
      <BrowserScanInstructions
        sourceId={SOURCE_ID}
        repositoryOwner={undefined}
        repositorySlug={undefined}
      />,
    );

    expect(screen.queryByRole("link", { name: "Open browser scan workflow" })).toBeNull();
    expect(screen.getByText(SOURCE_ID)).toBeVisible();
    expect(screen.getByText(/open your repository on GitHub/i)).toBeVisible();
    expect(screen.getByText(/Actions.*Browser job-board scan/i)).toBeVisible();
  });
});
