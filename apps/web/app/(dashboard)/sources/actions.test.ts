import { describe, expect, it } from "vitest";
import {
  runArchiveSourceAction,
  runCreateSourceAction,
  runPauseSourceAction,
  runReclassifySourceAction,
  runScanSourceNowAction,
  runUpdateSourceAction,
  type SourceActionDependencies,
  type SourceActionRuntime,
  type SourceActionState,
} from "../../../src/server/source-actions";

const SOURCE_ID = "00000000-0000-4000-8000-000000000001";

function previousState(): SourceActionState {
  return {
    status: "idle",
    fieldErrors: {},
    formError: null,
    message: null,
    sourceId: null,
  };
}

function form(values: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
}

function validSourceForm(overrides: Record<string, string> = {}): FormData {
  return form({
    companyName: "Acme",
    companyKind: "standard",
    sourceName: "Acme careers",
    url: "https://boards.greenhouse.io/acme",
    ...overrides,
  });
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
        scanRunId: "20000000-0000-4000-8000-000000000001",
        skipped: false,
        sourcesSucceeded: 1,
        sourcesFailed: 0,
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

describe("source action authorization and validation", () => {
  it("authorizes before reading create input or composing production effects", async () => {
    const events: string[] = [];
    const unreadable = {
      get() {
        events.push("parse");
        throw new Error("input must not be read");
      },
    };
    const deps = dependencies({
      authorize: async () => {
        events.push("authorize");
        throw new Error("redirected");
      },
      compose: async () => {
        events.push("compose");
        return runtime();
      },
    });

    await expect(runCreateSourceAction(previousState(), unreadable, deps)).rejects.toThrow(
      "redirected",
    );
    expect(events).toEqual(["authorize"]);
  });

  it("returns stable independent field errors without composing effects", async () => {
    let composed = false;
    const result = await runCreateSourceAction(
      previousState(),
      form({ companyName: "", sourceName: "", url: "", companyKind: "standard" }),
      dependencies({
        compose: async () => {
          composed = true;
          return runtime();
        },
      }),
    );

    expect(result).toEqual({
      status: "error",
      fieldErrors: {
        companyName: "Company name is required",
        sourceName: "Source name is required",
        url: "Career URL is required",
      },
      formError: "Please correct the highlighted fields.",
      message: null,
      sourceId: null,
    });
    expect(composed).toBe(false);
  });

  it("rejects a malformed or non-HTTPS career URL before composing effects", async () => {
    for (const url of ["not a URL", "http://example.com/jobs"]) {
      let composed = false;
      const result = await runCreateSourceAction(
        previousState(),
        validSourceForm({ url }),
        dependencies({
          compose: async () => {
            composed = true;
            return runtime();
          },
        }),
      );

      expect(result.fieldErrors.url).toBe("Enter a valid HTTPS career URL");
      expect(composed).toBe(false);
    }
  });

  it("maps onboarding failures to a safe URL error without exposing raw network text", async () => {
    const result = await runCreateSourceAction(
      previousState(),
      validSourceForm(),
      dependencies({
        compose: async () =>
          runtime({
            createSource: async () => {
              throw new Error("connect ECONNREFUSED 169.254.169.254 secret-token");
            },
          }),
      }),
    );

    expect(result.fieldErrors.url).toBe("Career URL must resolve to a public HTTPS source");
    expect(JSON.stringify(result)).not.toContain("169.254.169.254");
    expect(JSON.stringify(result)).not.toContain("secret-token");
  });

  it("validates edit fields and supplies the source UUID to the update seam", async () => {
    const updates: unknown[] = [];
    const result = await runUpdateSourceAction(
      previousState(),
      validSourceForm({ sourceId: SOURCE_ID, companyKind: "goal" }),
      dependencies({
        compose: async () =>
          runtime({
            updateSource: async (input) => {
              updates.push(input);
              return { id: input.sourceId };
            },
          }),
      }),
    );

    expect(updates).toEqual([
      {
        sourceId: SOURCE_ID,
        companyName: "Acme",
        companyKind: "goal",
        sourceName: "Acme careers",
        url: "https://boards.greenhouse.io/acme",
      },
    ]);
    expect(result).toMatchObject({ status: "success", sourceId: SOURCE_ID });
  });

  it.each([
    ["pause", runPauseSourceAction],
    ["archive", runArchiveSourceAction],
  ] as const)("requires an admin session before parsing a %s request", async (_name, action) => {
    const events: string[] = [];
    const unreadable = {
      get() {
        events.push("parse");
        throw new Error("input must not be read");
      },
    };

    await expect(
      action(
        previousState(),
        unreadable,
        dependencies({
          authorize: async () => {
            events.push("authorize");
            throw new Error("redirected");
          },
          compose: async () => {
            events.push("compose");
            return runtime();
          },
        }),
      ),
    ).rejects.toThrow("redirected");
    expect(events).toEqual(["authorize"]);
  });
});

describe("source reclassification actions", () => {
  it.each([
    [
      "unsupported adapter",
      { adapterType: "unsupported", runtime: "vercel", adapterConfig: "{}" },
      "Choose a supported adapter",
    ],
    [
      "inconsistent ATS runtime",
      {
        adapterType: "greenhouse",
        runtime: "github_actions",
        adapterConfig: '{"boardToken":"acme"}',
      },
      "greenhouse sources must run on vercel",
    ],
    [
      "inconsistent browser runtime",
      { adapterType: "playwright", runtime: "vercel", adapterConfig: "{}" },
      "playwright sources must run on github_actions",
    ],
  ])("rejects %s", async (_label, patch, error) => {
    let composed = false;
    const result = await runReclassifySourceAction(
      previousState(),
      form({ sourceId: SOURCE_ID, intent: "override", ...patch }),
      dependencies({
        compose: async () => {
          composed = true;
          return runtime();
        },
      }),
    );

    expect(result.fieldErrors.adapterType ?? result.fieldErrors.runtime).toBe(error);
    expect(composed).toBe(false);
  });

  it.each([
    ["malformed JSON", "{"],
    ["an array", "[]"],
    ["credential-like unknown keys", '{"apiKey":"secret"}'],
    ["unknown ATS keys", '{"boardToken":"acme","extra":"value"}'],
    ["missing ATS identity", "{}"],
  ])("rejects %s adapter configuration", async (_label, adapterConfig) => {
    const result = await runReclassifySourceAction(
      previousState(),
      form({
        sourceId: SOURCE_ID,
        intent: "override",
        adapterType: "greenhouse",
        runtime: "vercel",
        adapterConfig,
      }),
      dependencies(),
    );

    expect(result.fieldErrors.adapterConfig).toBeTruthy();
  });

  it.each([
    ["an incomplete selector set", '{"itemSelector":".job","titleSelector":".title"}'],
    ["invalid selector syntax", '{"itemSelector":"[","titleSelector":".title","urlSelector":"a"}'],
  ])("uses the Task 8 parser to reject %s", async (_label, adapterConfig) => {
    const result = await runReclassifySourceAction(
      previousState(),
      form({
        sourceId: SOURCE_ID,
        intent: "override",
        adapterType: "static-html",
        runtime: "vercel",
        adapterConfig,
      }),
      dependencies(),
    );

    expect(result.fieldErrors.adapterConfig).toBe("Enter valid selector configuration JSON");
  });

  it("normalizes valid selector configuration before applying an override", async () => {
    const applied: unknown[] = [];
    const result = await runReclassifySourceAction(
      previousState(),
      form({
        sourceId: SOURCE_ID,
        intent: "override",
        adapterType: "static-html",
        runtime: "vercel",
        adapterConfig:
          '{"itemSelector":" .job ","titleSelector":" .title ","urlSelector":" a.apply "}',
      }),
      dependencies({
        compose: async () =>
          runtime({
            applyOverride: async (input) => {
              applied.push(input);
            },
          }),
      }),
    );

    expect(applied).toEqual([
      {
        sourceId: SOURCE_ID,
        adapterType: "static-html",
        runtime: "vercel",
        adapterConfig: {
          itemSelector: ".job",
          titleSelector: ".title",
          urlSelector: "a.apply",
        },
      },
    ]);
    expect(result.status).toBe("success");
  });

  it("resets to freshly detected values through a distinct reset seam", async () => {
    const resets: string[] = [];
    const result = await runReclassifySourceAction(
      previousState(),
      form({ sourceId: SOURCE_ID, intent: "reset" }),
      dependencies({
        compose: async () =>
          runtime({
            resetClassification: async (sourceId) => {
              resets.push(sourceId);
            },
          }),
      }),
    );

    expect(resets).toEqual([SOURCE_ID]);
    expect(result).toMatchObject({ status: "success", sourceId: SOURCE_ID });
  });
});

describe("source mutation durability boundaries", () => {
  it("revalidates source pages only after create succeeds", async () => {
    const successPaths: string[] = [];
    const success = await runCreateSourceAction(
      previousState(),
      validSourceForm(),
      dependencies({
        compose: async () => runtime({ revalidatePath: (path) => successPaths.push(path) }),
      }),
    );
    expect(success.status).toBe("success");
    expect(successPaths).toEqual(["/", "/sources", `/sources/${SOURCE_ID}`]);

    const failedPaths: string[] = [];
    const failed = await runCreateSourceAction(
      previousState(),
      validSourceForm(),
      dependencies({
        compose: async () =>
          runtime({
            createSource: async () => {
              throw new Error("database unavailable");
            },
            revalidatePath: (path) => failedPaths.push(path),
          }),
      }),
    );
    expect(failed.status).toBe("error");
    expect(failedPaths).toEqual([]);
  });

  it("requires explicit archive confirmation before mutation or revalidation", async () => {
    const events: string[] = [];
    const missing = await runArchiveSourceAction(
      previousState(),
      form({ sourceId: SOURCE_ID, confirmation: "" }),
      dependencies({
        compose: async () => {
          events.push("compose");
          return runtime();
        },
      }),
    );
    expect(missing.fieldErrors.confirmation).toBe("Confirm archive to continue");
    expect(events).toEqual([]);

    const confirmed = await runArchiveSourceAction(
      previousState(),
      form({ sourceId: SOURCE_ID, confirmation: "archive" }),
      dependencies({
        compose: async () =>
          runtime({
            archiveSource: async (sourceId, archivedAt) => {
              events.push(`archive:${sourceId}:${archivedAt.toISOString()}`);
            },
            revalidatePath: (path) => events.push(`revalidate:${path}`),
          }),
      }),
    );
    expect(confirmed.status).toBe("success");
    expect(events).toEqual([
      `archive:${SOURCE_ID}:2026-08-27T15:00:00.000Z`,
      "revalidate:/",
      "revalidate:/sources",
    ]);
  });

  it.each([
    {
      label: "a lease race",
      summary: { skipped: true, sourcesSucceeded: 0, sourcesFailed: 0 },
      outcome: "busy",
      expectedStatus: "error",
      expectedMessage: "The source is already being scanned or is no longer eligible. Try again.",
      expectedPaths: [],
    },
    {
      label: "zero terminal outcomes",
      summary: { skipped: false, sourcesSucceeded: 0, sourcesFailed: 0 },
      outcome: "busy",
      expectedStatus: "error",
      expectedMessage: "The source is already being scanned or is no longer eligible. Try again.",
      expectedPaths: [],
    },
    {
      label: "one failed terminal outcome",
      summary: { skipped: false, sourcesSucceeded: 0, sourcesFailed: 1 },
      outcome: "failed",
      expectedStatus: "error",
      expectedMessage:
        "The manual scan finished with a source failure. Review the latest diagnostics.",
      expectedPaths: ["/", "/sources", `/sources/${SOURCE_ID}`],
    },
    {
      label: "one successful terminal outcome",
      summary: { skipped: false, sourcesSucceeded: 1, sourcesFailed: 0 },
      outcome: "succeeded",
      expectedStatus: "success",
      expectedMessage: "Manual scan completed successfully",
      expectedPaths: ["/", "/sources", `/sources/${SOURCE_ID}`],
    },
  ] as const)(
    "reports $label accurately and revalidates only after a durable outcome",
    async ({ summary, outcome, expectedStatus, expectedMessage, expectedPaths }) => {
      const paths: string[] = [];
      const result = await runScanSourceNowAction(
        previousState(),
        form({ sourceId: SOURCE_ID }),
        dependencies({
          compose: async () =>
            runtime({
              scanSourceNow: async () => ({
                outcome,
                summary: {
                  scanRunId: "20000000-0000-4000-8000-000000000001",
                  ...summary,
                  newApplyNowJobIds: [],
                  newGoalJobIds: [],
                },
              }),
              revalidatePath: (path) => paths.push(path),
            }),
        }),
      );

      expect(result.status).toBe(expectedStatus);
      expect(result.message ?? result.formError).toBe(expectedMessage);
      expect(paths).toEqual(expectedPaths);
    },
  );

  it("does not revalidate when the manual scan throws before a durable outcome", async () => {
    const failureEvents: string[] = [];

    const failed = await runScanSourceNowAction(
      previousState(),
      form({ sourceId: SOURCE_ID }),
      dependencies({
        compose: async () =>
          runtime({
            scanSourceNow: async () => {
              throw new Error("not eligible");
            },
            revalidatePath: (path) => failureEvents.push(path),
          }),
      }),
    );
    expect(failed.status).toBe("error");
    expect(failureEvents).toEqual([]);
  });
});
