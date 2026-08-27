import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import type { SafeFetch } from "@job-monitor/adapters";
import type { ValidatedUrl } from "@job-monitor/core";
import type { EmailSender } from "@job-monitor/email";

export type E2eServerRuntime = {
  adminSession: {
    user: { email: string; name: string };
    expires: string;
  };
  sender: EmailSender;
  fetch: SafeFetch;
  validateSourceUrl(input: string): ValidatedUrl;
  now(): Date;
};

function enabled(env: NodeJS.ProcessEnv): boolean {
  return (
    env.JOB_MONITOR_E2E_MODE === "playwright" &&
    env.CI === "true" &&
    env.NODE_ENV !== "production" &&
    env.VERCEL_ENV !== "production"
  );
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Invalid E2E server configuration: ${name}`);
  return value;
}

function fixtureOrigin(env: NodeJS.ProcessEnv): URL {
  const origin = new URL(required(env, "JOB_MONITOR_E2E_FIXTURE_ORIGIN"));
  if (
    origin.protocol !== "http:" ||
    (origin.hostname !== "127.0.0.1" && origin.hostname !== "[::1]" && origin.hostname !== "::1") ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  ) {
    throw new Error("Invalid E2E server configuration: fixture origin");
  }
  return origin;
}

function fixtureToken(value: string): string | null {
  return /^e2e-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) ? value : null;
}

function validateSource(input: string): ValidatedUrl {
  const url = new URL(input);
  const segments = url.pathname.split("/").filter(Boolean);
  if (
    url.protocol !== "https:" ||
    url.hostname !== "job-boards.greenhouse.io" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    segments.length !== 1 ||
    fixtureToken(segments[0] ?? "") === null
  ) {
    throw new Error("E2E fixture source URL required");
  }
  return { url, hostname: url.hostname, addresses: ["192.0.2.1"] };
}

function fixtureAdapterTarget(input: string, origin: URL): URL {
  const url = new URL(input);
  const match = /^\/v1\/boards\/([^/]+)\/jobs$/.exec(url.pathname);
  if (
    url.protocol !== "https:" ||
    url.hostname !== "boards-api.greenhouse.io" ||
    url.username ||
    url.password ||
    url.hash ||
    match === null ||
    fixtureToken(decodeURIComponent(match[1] ?? "")) === null ||
    url.searchParams.size !== 1 ||
    url.searchParams.get("content") !== "true"
  ) {
    throw new Error("E2E fixture adapter URL required");
  }
  return new URL(`${url.pathname}${url.search}`, origin);
}

function controlledFetch(origin: URL): SafeFetch {
  return async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if ([...headers.keys()].some((name) => name.toLowerCase() !== "accept")) {
      throw new Error("E2E fixture adapter headers are not allowed");
    }
    return fetch(fixtureAdapterTarget(input, origin), {
      headers,
      redirect: "error",
      ...(init.signal === undefined ? {} : { signal: init.signal }),
    });
  };
}

function controlledNow(clockPath: string): Date {
  const value = readFileSync(clockPath, "utf8").trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    throw new Error("Invalid E2E server clock");
  }
  const now = new Date(value);
  if (!Number.isFinite(now.getTime()) || now.toISOString() !== value) {
    throw new Error("Invalid E2E server clock");
  }
  return now;
}

export function createE2eServerRuntime(env: NodeJS.ProcessEnv): E2eServerRuntime | null {
  if (!enabled(env)) return null;
  const origin = fixtureOrigin(env);
  const clockPath = required(env, "JOB_MONITOR_E2E_CLOCK_FILE");
  const mailboxPath = required(env, "JOB_MONITOR_E2E_MAILBOX_FILE");
  const email = required(env, "ADMIN_EMAIL").toLowerCase();
  if (!email.includes("@")) throw new Error("Invalid E2E server configuration: ADMIN_EMAIL");
  return {
    adminSession: {
      user: { email, name: "Playwright owner" },
      expires: "2099-01-01T00:00:00.000Z",
    },
    sender: {
      async send(message) {
        const digest = createHash("sha256").update(message.idempotencyKey).digest("hex");
        appendFileSync(mailboxPath, `${JSON.stringify(message)}\n`, {
          encoding: "utf8",
          mode: 0o600,
        });
        return { messageId: `e2e-${digest.slice(0, 24)}` };
      },
    },
    fetch: controlledFetch(origin),
    validateSourceUrl: validateSource,
    now: () => controlledNow(clockPath),
  };
}
