import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const workspaceKey = createHash("sha256").update(process.cwd()).digest("hex").slice(0, 12);

export const E2E_WEB_ORIGIN = "http://127.0.0.1:3210";
export const E2E_FIXTURE_ORIGIN = "http://127.0.0.1:43123/";
export const E2E_RUNTIME_DIRECTORY = join(tmpdir(), `personal-job-monitor-e2e-${workspaceKey}`);
export const E2E_STATE_FILE = join(E2E_RUNTIME_DIRECTORY, "fixture-state.json");
export const E2E_CLOCK_FILE = join(E2E_RUNTIME_DIRECTORY, "clock.txt");
export const E2E_MAILBOX_FILE = join(E2E_RUNTIME_DIRECTORY, "mailbox.jsonl");
export const E2E_CRON_SECRET = "e2e-cron-secret-that-is-at-least-32-characters";
export const E2E_SCRAPER_SECRET = "e2e-scraper-secret-that-is-at-least-32-characters";
