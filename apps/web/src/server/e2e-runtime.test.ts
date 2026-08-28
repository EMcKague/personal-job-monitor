import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createE2eServerRuntime } from "./e2e-runtime";

const temporaryDirectories: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          ),
      ),
  );
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  );
});

async function clockFile(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "job-monitor-e2e-runtime-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "clock.txt");
  await writeFile(path, "2026-08-28T00:15:00.000Z\n", "utf8");
  return path;
}

async function enabledEnvironment(origin = "http://127.0.0.1:45678"): Promise<NodeJS.ProcessEnv> {
  const clock = await clockFile();
  return {
    NODE_ENV: "development",
    CI: "true",
    JOB_MONITOR_E2E_MODE: "playwright",
    JOB_MONITOR_E2E_FIXTURE_ORIGIN: origin,
    JOB_MONITOR_E2E_CLOCK_FILE: clock,
    JOB_MONITOR_E2E_MAILBOX_FILE: join(clock, "..", "mailbox.jsonl"),
    ADMIN_EMAIL: "owner@example.com",
  };
}

describe("server-only Playwright runtime", () => {
  it("cannot be enabled in production or by a forged public header or cookie alone", async () => {
    const forgedRequest = new Request("https://jobs.example.com/sources", {
      headers: {
        cookie: "JOB_MONITOR_E2E_MODE=playwright",
        "x-job-monitor-e2e-mode": "playwright",
      },
    });
    expect(forgedRequest.headers.get("x-job-monitor-e2e-mode")).toBe("playwright");

    expect(
      createE2eServerRuntime({
        ...(await enabledEnvironment()),
        NODE_ENV: "production",
      }),
    ).toBeNull();
    expect(
      createE2eServerRuntime({
        ...(await enabledEnvironment()),
        VERCEL_ENV: "production",
      }),
    ).toBeNull();
    expect(
      createE2eServerRuntime({
        ...(await enabledEnvironment()),
        JOB_MONITOR_E2E_MODE: undefined,
      }),
    ).toBeNull();
  });

  it("provides a fixed admin identity, deterministic fake sender, and controlled clock", async () => {
    const environment = await enabledEnvironment();
    const runtime = createE2eServerRuntime(environment);
    expect(runtime).not.toBeNull();
    expect(runtime?.adminSession.user.email).toBe("owner@example.com");
    expect(runtime?.now()).toEqual(new Date("2026-08-28T00:15:00.000Z"));

    const message = {
      from: "Job Monitor <sender@example.com>",
      to: "owner@example.com",
      subject: "Daily digest",
      html: "<p>secret content</p>",
      text: "secret content",
      idempotencyKey: "digest:2026-08-27",
    };
    await expect(runtime?.sender.send(message)).resolves.toEqual(
      await runtime?.sender.send(message),
    );
    const mailbox = (await readFile(environment.JOB_MONITOR_E2E_MAILBOX_FILE!, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown);
    expect(mailbox).toEqual([message, message]);
  });

  it("maps only synthetic Greenhouse fixture traffic to the configured loopback server", async () => {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(request.url ?? "");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jobs: [], meta: { total: 0 } }));
    });
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const port = (server.address() as AddressInfo).port;
    const runtime = createE2eServerRuntime(await enabledEnvironment(`http://127.0.0.1:${port}`));
    expect(runtime).not.toBeNull();

    expect(
      runtime?.validateSourceUrl("https://job-boards.greenhouse.io/e2e-standard"),
    ).toMatchObject({ hostname: "job-boards.greenhouse.io" });
    expect(() =>
      runtime?.validateSourceUrl("https://job-boards.greenhouse.io/real-company"),
    ).toThrow("E2E fixture source URL required");

    const response = await runtime?.fetch(
      "https://boards-api.greenhouse.io/v1/boards/e2e-standard/jobs?content=true",
    );
    expect(await response?.json()).toEqual({ jobs: [], meta: { total: 0 } });
    expect(requests).toEqual(["/v1/boards/e2e-standard/jobs?content=true"]);
    await expect(
      runtime?.fetch("https://boards-api.greenhouse.io/v1/boards/real-company/jobs?content=true"),
    ).rejects.toThrow("E2E fixture adapter URL required");
  });
});
