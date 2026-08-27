// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import {
  runCreateSourceAction,
  type SourceActionDependencies,
  type SourceActionRuntime,
  type SourceActionState,
} from "../src/server/source-actions";
import { SourceForm } from "./source-form";

const SOURCE_ID = "00000000-0000-4000-8000-000000000001";

afterEach(cleanup);

function state(): SourceActionState {
  return {
    status: "idle",
    fieldErrors: {},
    formError: null,
    message: null,
    sourceId: null,
  };
}

function runtime(overrides: Partial<SourceActionRuntime> = {}): SourceActionRuntime {
  return {
    createSource: async () => ({ id: SOURCE_ID }),
    updateSource: async ({ sourceId }) => ({ id: sourceId }),
    applyOverride: async () => undefined,
    resetClassification: async () => undefined,
    pauseSource: async () => undefined,
    archiveSource: async () => undefined,
    scanSourceNow: async () => ({
      outcome: "succeeded",
      summary: {
        scanRunId: "00000000-0000-4000-8000-000000000002",
        sourcesSucceeded: 1,
        sourcesFailed: 0,
        skipped: false,
        newApplyNowJobIds: [],
        newGoalJobIds: [],
      },
    }),
    now: () => new Date("2026-08-27T15:00:00.000Z"),
    revalidatePath: () => undefined,
    ...overrides,
  };
}

function dependencies(overrides: Partial<SourceActionDependencies> = {}): SourceActionDependencies {
  return {
    authorize: async () => undefined,
    compose: async () => runtime(),
    ...overrides,
  };
}

describe("SourceForm", () => {
  it("shows independently linked company, source-name, and career-URL errors", async () => {
    const user = userEvent.setup();
    const action = (previous: SourceActionState, data: FormData) =>
      runCreateSourceAction(previous, data, dependencies());
    render(<SourceForm action={action} />);

    await user.click(screen.getByRole("button", { name: "Add source" }));

    const summary = await screen.findByRole("alert");
    expect(within(summary).getByText("Please correct the highlighted fields.")).toBeVisible();
    const companyError = screen.getByText("Company name is required");
    const sourceError = screen.getByText("Source name is required");
    const urlError = screen.getByText("Career URL is required");
    expect(companyError).toBeVisible();
    expect(sourceError).toBeVisible();
    expect(urlError).toBeVisible();
    expect(screen.getByLabelText("Company name")).toHaveAttribute(
      "aria-describedby",
      companyError.id,
    );
    expect(screen.getByLabelText("Source name")).toHaveAttribute(
      "aria-describedby",
      sourceError.id,
    );
    expect(screen.getByLabelText("Career URL")).toHaveAttribute("aria-describedby", urlError.id);
  });

  it("defaults a new source to the standard company kind", () => {
    const action = (previous: SourceActionState, data: FormData) =>
      runCreateSourceAction(previous, data, dependencies());
    render(<SourceForm action={action} />);

    expect(screen.getByRole("combobox", { name: "Company kind" })).toHaveValue("standard");
  });

  it("announces a successful save and exposes the durable source link", async () => {
    const user = userEvent.setup();
    const action = (previous: SourceActionState, data: FormData) =>
      runCreateSourceAction(previous, data, dependencies());
    render(<SourceForm action={action} />);

    await user.type(screen.getByLabelText("Company name"), "Acme");
    await user.type(screen.getByLabelText("Source name"), "Acme careers");
    await user.type(screen.getByLabelText("Career URL"), "https://boards.greenhouse.io/acme");
    await user.click(screen.getByRole("button", { name: "Add source" }));

    expect(await screen.findByRole("status")).toHaveTextContent("Source saved");
    expect(screen.getByRole("link", { name: "View source" })).toHaveAttribute(
      "href",
      `/sources/${SOURCE_ID}`,
    );
  });

  it("renders detected and effective classification, override state, status, and diagnostics", () => {
    const action = async () => state();
    render(
      <SourceForm
        action={action}
        mode="edit"
        initialValues={{
          companyName: "Canopy",
          companyKind: "standard",
          sourceName: "Canopy careers",
          url: "https://jobs.example.com/canopy",
        }}
        classification={{
          detectedAdapter: "static-html",
          detectedRuntime: "vercel",
          detectionConfidence: "medium",
          effectiveAdapter: "playwright",
          effectiveRuntime: "github_actions",
          adapterOverridden: true,
          runtimeOverridden: true,
          status: "warning",
          diagnostics: [
            {
              category: "markup_changed",
              message: "The board markup changed.",
            },
          ],
        }}
      />,
    );

    expect(screen.getByRole("heading", { name: "Classification" })).toBeVisible();
    expect(screen.getByText("static-html / vercel")).toBeVisible();
    expect(screen.getByText("playwright / github_actions")).toBeVisible();
    expect(screen.getByText("Medium confidence")).toBeVisible();
    expect(screen.getByText("Manual adapter and runtime override")).toBeVisible();
    expect(screen.getByText("Warning")).toBeVisible();
    expect(screen.getByText("The board markup changed.")).toBeVisible();
  });

  it("labels detection confidence as not recorded when it cannot be recovered exactly", () => {
    render(
      <SourceForm
        action={async () => state()}
        mode="edit"
        classification={{
          detectedAdapter: "unsupported",
          detectedRuntime: "vercel",
          detectionConfidence: null,
          effectiveAdapter: "unsupported",
          effectiveRuntime: "vercel",
          adapterOverridden: false,
          runtimeOverridden: false,
          status: "unsupported",
          diagnostics: [
            {
              category: "policy_disallowed",
              message: "The source did not pass policy checks.",
            },
          ],
        }}
      />,
    );

    expect(screen.getByText("Not recorded")).toBeVisible();
    expect(screen.queryByText(/high confidence/i)).not.toBeInTheDocument();
  });
});
