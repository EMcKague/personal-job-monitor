import { parseStaticHtml } from "@job-monitor/adapters";
import { z } from "zod";
import type { ManualSourceScanResult } from "./services/source-management";

export type SourceActionState = {
  status: "idle" | "error" | "success";
  fieldErrors: Record<string, string>;
  formError: string | null;
  message: string | null;
  sourceId: string | null;
};

export type SourceActionRuntime = {
  createSource(input: SourceFormValues): Promise<{ id: string }>;
  updateSource(input: SourceFormValues & { sourceId: string }): Promise<{ id: string }>;
  applyOverride(input: {
    sourceId: string;
    adapterType: SupportedAdapter;
    runtime: SourceRuntime;
    adapterConfig: Record<string, unknown>;
  }): Promise<void>;
  resetClassification(sourceId: string): Promise<void>;
  pauseSource(sourceId: string): Promise<void>;
  archiveSource(sourceId: string, archivedAt: Date): Promise<void>;
  scanSourceNow(sourceId: string): Promise<ManualSourceScanResult>;
  now(): Date;
  revalidatePath(path: string): void;
};

export type SourceActionDependencies = {
  authorize(): Promise<unknown>;
  compose(): Promise<SourceActionRuntime> | SourceActionRuntime;
};

export type SourceActionPayload = { get(name: string): FormDataEntryValue | null };

const requiredText = (label: string, maximum: number) =>
  z.string().trim().min(1, `${label} is required`).max(maximum, `${label} is too long`);

const careerUrl = z
  .string()
  .trim()
  .min(1, "Career URL is required")
  .max(2_048, "Career URL is too long")
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && url.username === "" && url.password === "";
    } catch {
      return false;
    }
  }, "Enter a valid HTTPS career URL");

export const SourceFormSchema = z.object({
  companyName: requiredText("Company name", 200),
  companyKind: z.enum(["standard", "goal"], { error: "Choose a company kind" }),
  sourceName: requiredText("Source name", 200),
  url: careerUrl,
});

export type SourceFormValues = z.infer<typeof SourceFormSchema>;
type SourceRuntime = "vercel" | "github_actions";
type SupportedAdapter = "greenhouse" | "lever" | "ashby" | "static-html" | "playwright";

const SOURCE_PATHS = ["/", "/sources"] as const;
const supportedAdapters = new Set<SupportedAdapter>([
  "greenhouse",
  "lever",
  "ashby",
  "static-html",
  "playwright",
]);
const selectorKeys = new Set([
  "itemSelector",
  "titleSelector",
  "urlSelector",
  "locationSelector",
  "descriptionSelector",
  "nextPageSelector",
]);

function fieldValue(payload: SourceActionPayload, name: string): string {
  const value = payload.get(name);
  return typeof value === "string" ? value : "";
}

function sourceFormInput(payload: SourceActionPayload): Record<string, string> {
  return {
    companyName: fieldValue(payload, "companyName"),
    companyKind: fieldValue(payload, "companyKind"),
    sourceName: fieldValue(payload, "sourceName"),
    url: fieldValue(payload, "url"),
  };
}

function issueErrors(error: z.ZodError): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const issue of error.issues) {
    const field = issue.path[0];
    if (typeof field === "string" && errors[field] === undefined) errors[field] = issue.message;
  }
  return errors;
}

function errorState(
  fieldErrors: Record<string, string>,
  formError = "Please correct the highlighted fields.",
): SourceActionState {
  return { status: "error", fieldErrors, formError, message: null, sourceId: null };
}

function safeFailure(message: string): SourceActionState {
  return errorState({}, message);
}

function successState(message: string, sourceId: string | null): SourceActionState {
  return {
    status: "success",
    fieldErrors: {},
    formError: null,
    message,
    sourceId,
  };
}

function looksLikeSourceUrlFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /(?:url|https|public|address|resolve|network|connect|timeout|fetch|http|econn)/i.test(
    error.message,
  );
}

function revalidateSource(runtime: SourceActionRuntime, sourceId: string): void {
  for (const path of SOURCE_PATHS) runtime.revalidatePath(path);
  runtime.revalidatePath(`/sources/${sourceId}`);
}

async function parseSourceForm(
  payload: SourceActionPayload,
): Promise<
  { success: true; data: SourceFormValues } | { success: false; state: SourceActionState }
> {
  const parsed = SourceFormSchema.safeParse(sourceFormInput(payload));
  if (parsed.success) return { success: true, data: parsed.data };
  return { success: false, state: errorState(issueErrors(parsed.error)) };
}

export async function runCreateSourceAction(
  _previous: SourceActionState,
  payload: SourceActionPayload,
  dependencies: SourceActionDependencies,
): Promise<SourceActionState> {
  await dependencies.authorize();
  const parsed = await parseSourceForm(payload);
  if (!parsed.success) return parsed.state;

  let runtime: SourceActionRuntime;
  try {
    runtime = await dependencies.compose();
    const source = await runtime.createSource(parsed.data);
    revalidateSource(runtime, source.id);
    return successState("Source saved", source.id);
  } catch (error) {
    if (looksLikeSourceUrlFailure(error)) {
      return errorState(
        { url: "Career URL must resolve to a public HTTPS source" },
        "The career URL could not be validated.",
      );
    }
    return safeFailure("The source could not be saved. Try again.");
  }
}

export async function runUpdateSourceAction(
  _previous: SourceActionState,
  payload: SourceActionPayload,
  dependencies: SourceActionDependencies,
): Promise<SourceActionState> {
  await dependencies.authorize();
  const sourceId = fieldValue(payload, "sourceId");
  const id = z.uuid().safeParse(sourceId);
  const form = await parseSourceForm(payload);
  const errors = form.success ? {} : form.state.fieldErrors;
  if (!id.success) errors.sourceId = "Source could not be identified";
  if (!form.success || !id.success) return errorState(errors);

  try {
    const runtime = await dependencies.compose();
    const source = await runtime.updateSource({ sourceId: id.data, ...form.data });
    revalidateSource(runtime, source.id);
    return successState("Source changes saved", source.id);
  } catch (error) {
    if (looksLikeSourceUrlFailure(error)) {
      return errorState(
        { url: "Career URL must resolve to a public HTTPS source" },
        "The career URL could not be validated.",
      );
    }
    return safeFailure("The source changes could not be saved. Try again.");
  }
}

function parseObjectJson(value: string): Record<string, unknown> | null {
  if (value.length > 20_000) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function atsConfig(
  adapter: "greenhouse" | "lever" | "ashby",
  raw: Record<string, unknown>,
): Record<string, unknown> | null {
  const key = adapter === "greenhouse" ? "boardToken" : adapter === "lever" ? "site" : "board";
  if (Object.keys(raw).length !== 1 || typeof raw[key] !== "string") return null;
  const value = raw[key].trim();
  return value === "" ? null : { [key]: value };
}

function selectorConfig(raw: Record<string, unknown>): Record<string, unknown> | null {
  const entries = Object.entries(raw);
  if (entries.some(([key, value]) => !selectorKeys.has(key) || typeof value !== "string")) {
    return null;
  }
  const normalized = Object.fromEntries(
    entries.map(([key, value]) => [key, (value as string).trim()]),
  );
  try {
    parseStaticHtml({
      html: "<!doctype html><html><body></body></html>",
      baseUrl: "https://example.com/",
      ...(entries.length === 0 ? {} : { config: normalized }),
    });
    return normalized;
  } catch {
    return null;
  }
}

function overrideInput(payload: SourceActionPayload):
  | {
      success: true;
      data: {
        sourceId: string;
        adapterType: SupportedAdapter;
        runtime: SourceRuntime;
        adapterConfig: Record<string, unknown>;
      };
    }
  | { success: false; state: SourceActionState } {
  const sourceId = z.uuid().safeParse(fieldValue(payload, "sourceId"));
  const rawAdapter = fieldValue(payload, "adapterType");
  const rawRuntime = fieldValue(payload, "runtime");
  const errors: Record<string, string> = {};
  if (!sourceId.success) errors.sourceId = "Source could not be identified";
  if (!supportedAdapters.has(rawAdapter as SupportedAdapter)) {
    errors.adapterType = "Choose a supported adapter";
  }
  const runtime = z.enum(["vercel", "github_actions"]).safeParse(rawRuntime);
  if (!runtime.success) errors.runtime = "Choose a supported runtime";
  const adapter = supportedAdapters.has(rawAdapter as SupportedAdapter)
    ? (rawAdapter as SupportedAdapter)
    : null;
  if (adapter && runtime.success) {
    const requiredRuntime = adapter === "playwright" ? "github_actions" : "vercel";
    if (runtime.data !== requiredRuntime) {
      errors.runtime = `${adapter} sources must run on ${requiredRuntime}`;
    }
  }
  const rawConfig = parseObjectJson(fieldValue(payload, "adapterConfig"));
  let adapterConfig: Record<string, unknown> | null = null;
  if (rawConfig === null) {
    errors.adapterConfig = "Enter valid adapter configuration JSON";
  } else if (adapter === "greenhouse" || adapter === "lever" || adapter === "ashby") {
    adapterConfig = atsConfig(adapter, rawConfig);
    if (adapterConfig === null) {
      errors.adapterConfig = `Configuration must contain only a non-empty ${
        adapter === "greenhouse" ? "boardToken" : adapter === "lever" ? "site" : "board"
      }`;
    }
  } else if (adapter === "static-html" || adapter === "playwright") {
    adapterConfig = selectorConfig(rawConfig);
    if (adapterConfig === null) {
      errors.adapterConfig = "Enter valid selector configuration JSON";
    }
  }

  if (
    Object.keys(errors).length > 0 ||
    !sourceId.success ||
    adapter === null ||
    !runtime.success ||
    adapterConfig === null
  ) {
    return { success: false, state: errorState(errors) };
  }
  return {
    success: true,
    data: { sourceId: sourceId.data, adapterType: adapter, runtime: runtime.data, adapterConfig },
  };
}

export async function runReclassifySourceAction(
  _previous: SourceActionState,
  payload: SourceActionPayload,
  dependencies: SourceActionDependencies,
): Promise<SourceActionState> {
  await dependencies.authorize();
  const intent = fieldValue(payload, "intent");
  const id = z.uuid().safeParse(fieldValue(payload, "sourceId"));
  if (intent === "reset") {
    if (!id.success) return errorState({ sourceId: "Source could not be identified" });
    try {
      const runtime = await dependencies.compose();
      await runtime.resetClassification(id.data);
      revalidateSource(runtime, id.data);
      return successState("Classification reset to freshly detected values", id.data);
    } catch {
      return safeFailure("The source classification could not be reset. Try again.");
    }
  }
  if (intent !== "override") return errorState({ intent: "Choose a classification action" });
  const parsed = overrideInput(payload);
  if (!parsed.success) return parsed.state;
  try {
    const runtime = await dependencies.compose();
    await runtime.applyOverride(parsed.data);
    revalidateSource(runtime, parsed.data.sourceId);
    return successState("Manual classification saved", parsed.data.sourceId);
  } catch {
    return safeFailure("The manual classification could not be saved. Try again.");
  }
}

async function sourceIdAction(
  payload: SourceActionPayload,
  dependencies: SourceActionDependencies,
  mutation: (runtime: SourceActionRuntime, sourceId: string) => Promise<void>,
  successMessage: string,
): Promise<SourceActionState> {
  await dependencies.authorize();
  const id = z.uuid().safeParse(fieldValue(payload, "sourceId"));
  if (!id.success) return errorState({ sourceId: "Source could not be identified" });
  try {
    const runtime = await dependencies.compose();
    await mutation(runtime, id.data);
    revalidateSource(runtime, id.data);
    return successState(successMessage, id.data);
  } catch {
    return safeFailure("The source action could not be completed. Try again.");
  }
}

export async function runPauseSourceAction(
  _previous: SourceActionState,
  payload: SourceActionPayload,
  dependencies: SourceActionDependencies,
): Promise<SourceActionState> {
  return sourceIdAction(
    payload,
    dependencies,
    (runtime, sourceId) => runtime.pauseSource(sourceId),
    "Source paused",
  );
}

export async function runArchiveSourceAction(
  _previous: SourceActionState,
  payload: SourceActionPayload,
  dependencies: SourceActionDependencies,
): Promise<SourceActionState> {
  await dependencies.authorize();
  const id = z.uuid().safeParse(fieldValue(payload, "sourceId"));
  const confirmation = fieldValue(payload, "confirmation");
  const errors: Record<string, string> = {};
  if (!id.success) errors.sourceId = "Source could not be identified";
  if (confirmation !== "archive") errors.confirmation = "Confirm archive to continue";
  if (Object.keys(errors).length > 0 || !id.success) return errorState(errors);

  try {
    const runtime = await dependencies.compose();
    await runtime.archiveSource(id.data, runtime.now());
    for (const path of SOURCE_PATHS) runtime.revalidatePath(path);
    return successState("Source archived; scan and job history were preserved", null);
  } catch {
    return safeFailure("The source could not be archived. Try again.");
  }
}

export async function runScanSourceNowAction(
  _previous: SourceActionState,
  payload: SourceActionPayload,
  dependencies: SourceActionDependencies,
): Promise<SourceActionState> {
  await dependencies.authorize();
  const id = z.uuid().safeParse(fieldValue(payload, "sourceId"));
  if (!id.success) return errorState({ sourceId: "Source could not be identified" });
  try {
    const runtime = await dependencies.compose();
    const result = await runtime.scanSourceNow(id.data);
    if (result.outcome === "busy") {
      return safeFailure(
        "The source is already being scanned or is no longer eligible. Try again.",
      );
    }
    revalidateSource(runtime, id.data);
    if (result.outcome === "failed") {
      return safeFailure(
        "The manual scan finished with a source failure. Review the latest diagnostics.",
      );
    }
    return successState("Manual scan completed successfully", id.data);
  } catch {
    return safeFailure("The source action could not be completed. Try again.");
  }
}
