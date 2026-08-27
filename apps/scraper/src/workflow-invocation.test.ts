import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { parseCliArguments } from "./cli";

const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));
const probeMarker = "__WORKFLOW_ARGUMENTS__";

type ProcessResult = {
  code: number | null;
  stdout: string;
  stderr: string;
};

type Workflow = {
  jobs: Record<string, { steps: Array<{ name?: string; run?: string }> }>;
};

let probeDirectory = "";

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

async function workflowStep(path: string, jobName: string, stepName: string): Promise<string> {
  const source = await readFile(join(repositoryRoot, path), "utf8");
  const workflow = parse(source) as Workflow;
  const run = workflow.jobs[jobName]?.steps.find((step) => step.name === stepName)?.run;
  if (run === undefined) throw new Error(`Missing workflow step: ${stepName}`);
  return run;
}

async function spawnShell(command: string, env: NodeJS.ProcessEnv): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("/bin/bash", ["-euo", "pipefail", "-c", command], {
      cwd: repositoryRoot,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function parsedProbe(result: ProcessResult): { mode: string; args: string[] } {
  const line = result.stdout.split("\n").find((candidate) => candidate.startsWith(probeMarker));
  if (line === undefined) throw new Error(`Missing argument probe output: ${result.stdout}`);
  return JSON.parse(line.slice(probeMarker.length)) as { mode: string; args: string[] };
}

async function runPinnedWorkflowCommand(
  command: string,
  env: NodeJS.ProcessEnv,
  expectedArguments: string[],
): Promise<ProcessResult> {
  const packagePrefix = "pnpm --filter @job-monitor/scraper";
  if (!command.startsWith(packagePrefix))
    throw new Error(`Unexpected workflow command: ${command}`);
  const probeCommand = command.replace(packagePrefix, `pnpm --dir ${shellQuote(probeDirectory)}`);
  return spawnShell(probeCommand, {
    ...env,
    EXPECTED_WORKFLOW_ARGUMENTS: JSON.stringify(expectedArguments),
  });
}

beforeAll(async () => {
  probeDirectory = await mkdtemp(join(tmpdir(), "job-monitor-workflow-arguments-"));
  await writeFile(
    join(probeDirectory, "package.json"),
    JSON.stringify({
      private: true,
      scripts: {
        "live-smoke": "node probe.mjs live-smoke",
        scan: "node probe.mjs scan",
      },
    }),
  );
  await writeFile(
    join(probeDirectory, "probe.mjs"),
    `const mode = process.argv[2];
const args = process.argv.slice(3);
const expected = JSON.parse(process.env.EXPECTED_WORKFLOW_ARGUMENTS ?? "[]");
console.log(${JSON.stringify(probeMarker)} + JSON.stringify({ mode, args }));
if (process.env.WORKFLOW_PROBE_FAILURE === "true") {
  console.error('{"trigger":"live_smoke","completionState":"failed"}');
  process.exitCode = 23;
} else if (JSON.stringify(args) !== JSON.stringify(expected)) {
  process.exitCode = 17;
}
`,
  );
});

afterAll(async () => {
  if (probeDirectory !== "") await rm(probeDirectory, { recursive: true, force: true });
});

describe("pinned pnpm workflow argument forwarding", () => {
  it("passes the live-smoke URL through environment without command arguments", async () => {
    const sourceUrl = "https://sentinel.invalid/live-smoke";
    const command = await workflowStep(
      ".github/workflows/live-smoke.yml",
      "smoke",
      "Probe one source without persistence or email",
    );
    const expectedArguments: string[] = [];

    const version = await spawnShell("pnpm --version", {});
    const result = await runPinnedWorkflowCommand(
      command,
      { SOURCE_URL: sourceUrl },
      expectedArguments,
    );

    expect(version).toMatchObject({ code: 0, stdout: "9.12.0\n", stderr: "" });
    expect(result.stdout).not.toContain(sourceUrl);
    expect(result.stderr).not.toContain(sourceUrl);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    const forwarded = parsedProbe(result);
    expect(forwarded).toEqual({ mode: "live-smoke", args: expectedArguments });
  });

  it("keeps a failed pinned live-smoke wrapper from printing its environment URL", async () => {
    const sourceUrl = "https://sentinel.invalid/failure?private=value";
    const command = await workflowStep(
      ".github/workflows/live-smoke.yml",
      "smoke",
      "Probe one source without persistence or email",
    );

    const result = await runPinnedWorkflowCommand(
      command,
      { SOURCE_URL: sourceUrl, WORKFLOW_PROBE_FAILURE: "true" },
      [],
    );

    expect(result.stdout).not.toContain(sourceUrl);
    expect(result.stderr).not.toContain(sourceUrl);
    expect(result.code).toBe(23);
  });

  it("passes one selected browser source without changing the all-source invocation", async () => {
    const sourceId = "00000000-0000-4000-8000-000000000001";
    const selectedCommand = await workflowStep(
      ".github/workflows/browser-scan.yml",
      "scan",
      "Run one manually selected source",
    );
    const allCommand = await workflowStep(
      ".github/workflows/browser-scan.yml",
      "scan",
      "Run scheduled or all-source scan",
    );
    const selectedArguments = [`--source-id=${sourceId}`];

    const selected = await runPinnedWorkflowCommand(
      selectedCommand,
      { SOURCE_ID: sourceId },
      selectedArguments,
    );
    const all = await runPinnedWorkflowCommand(allCommand, {}, []);

    expect(selected).toMatchObject({ code: 0, stderr: "" });
    expect(parsedProbe(selected)).toEqual({ mode: "scan", args: selectedArguments });
    expect(parseCliArguments(parsedProbe(selected).args)).toEqual({ sourceId });
    expect(all).toMatchObject({ code: 0, stderr: "" });
    expect(parsedProbe(all)).toEqual({ mode: "scan", args: [] });
    expect(parseCliArguments(parsedProbe(all).args)).toEqual({});
  });
});
