import { readFileSync } from "node:fs";
import { createServer } from "node:http";

type StandardState = "initial" | "updated" | "failure" | "incomplete" | "empty";
type GoalState = "job" | "empty";
type FixtureState = { standard: StandardState; goal: GoalState };

function configuredStateFile(): string {
  const value = process.env.JOB_MONITOR_E2E_STATE_FILE?.trim();
  if (!value) throw new Error("JOB_MONITOR_E2E_STATE_FILE is required");
  return value;
}

function state(): FixtureState {
  const value = JSON.parse(readFileSync(configuredStateFile(), "utf8")) as unknown;
  if (
    value === null ||
    typeof value !== "object" ||
    !("standard" in value) ||
    !("goal" in value) ||
    !["initial", "updated", "failure", "incomplete", "empty"].includes(String(value.standard)) ||
    !["job", "empty"].includes(String(value.goal))
  ) {
    throw new Error("Invalid E2E fixture state");
  }
  return value as FixtureState;
}

function standardPayload(value: StandardState): unknown {
  if (value === "incomplete") return { jobs: [], meta: { total: 1 } };
  if (value === "empty") return { jobs: [], meta: { total: 0 } };
  const updated = value === "updated";
  return {
    jobs: [
      {
        id: 1001,
        absolute_url: "https://job-boards.greenhouse.io/e2e-standard/jobs/1001",
        title: "Software Engineer II",
        location: { name: "Remote — United States" },
        updated_at: updated ? "2026-08-27T19:00:00.000Z" : "2026-08-27T17:00:00.000Z",
        content: updated
          ? "<h2>Minimum requirements</h2><ul><li>Three years building TypeScript services</li></ul><h2>Preferred qualifications</h2><ul><li>PostgreSQL performance experience</li><li>Distributed systems experience</li></ul>"
          : "<h2>Minimum requirements</h2><ul><li>Three years building TypeScript services</li></ul><h2>Preferred qualifications</h2><ul><li>PostgreSQL experience</li></ul>",
      },
    ],
    meta: { total: 1 },
  };
}

function goalPayload(value: GoalState): unknown {
  if (value === "empty") return { jobs: [], meta: { total: 0 } };
  return {
    jobs: [
      {
        id: 2001,
        absolute_url: "https://job-boards.greenhouse.io/e2e-goal/jobs/2001",
        title: "Backend Software Engineer",
        location: { name: "Denver, Colorado" },
        updated_at: "2026-08-27T20:00:00.000Z",
        content:
          "<h2>Requirements</h2><ul><li>Build reliable backend services</li></ul><h2>Preferred qualifications</h2><ul><li>TypeScript experience</li></ul>",
      },
    ],
    meta: { total: 1 },
  };
}

const server = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (request.method === "GET" && url.pathname === "/" && url.search === "") {
    response.writeHead(204, { "cache-control": "no-store" });
    response.end();
    return;
  }

  let payload: unknown;
  if (request.method === "GET" && url.pathname === "/v1/boards/e2e-standard/jobs") {
    const standard = state().standard;
    if (standard === "failure") {
      response.writeHead(503, {
        "cache-control": "no-store",
        "content-type": "application/json",
      });
      response.end(JSON.stringify({ error: "fixture_unavailable" }));
      return;
    }
    payload = standardPayload(standard);
  } else if (request.method === "GET" && url.pathname === "/v1/boards/e2e-goal/jobs") {
    payload = goalPayload(state().goal);
  } else {
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "not_found" }));
    return;
  }
  if (url.searchParams.size !== 1 || url.searchParams.get("content") !== "true") {
    response.writeHead(400, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "invalid_fixture_request" }));
    return;
  }
  response.writeHead(200, {
    "cache-control": "no-store",
    "content-type": "application/json",
  });
  response.end(JSON.stringify(payload));
});

server.listen(43123, "127.0.0.1");

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => server.close(() => process.exit(0)));
}
