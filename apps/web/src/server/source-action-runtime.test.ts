import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({
  archiveSource: vi.fn(),
  createDatabase: vi.fn(),
  findSourceWithCompanyById: vi.fn(),
}));

vi.mock("@job-monitor/db", async () => {
  const actual = await vi.importActual<typeof import("@job-monitor/db")>("@job-monitor/db");
  return {
    ...actual,
    archiveSource: dbMocks.archiveSource,
    createDatabase: dbMocks.createDatabase,
    findSourceWithCompanyById: dbMocks.findSourceWithCompanyById,
  };
});

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { composeProductionSourceActionRuntime } from "./source-action-runtime";

beforeEach(() => {
  dbMocks.archiveSource.mockReset().mockResolvedValue(undefined);
  dbMocks.createDatabase.mockReset();
  dbMocks.findSourceWithCompanyById.mockReset().mockResolvedValue({ id: "source-1" });
  vi.stubEnv("DATABASE_URL", "postgresql://unused.example/job_monitor");
  vi.stubEnv("JOB_MONITOR_E2E_MODE", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("production source action database lifecycle", () => {
  it("does not wait on graceful close for a per-action database client", async () => {
    const forcedEnd = vi.fn(async () => undefined);
    const gracefulClose = vi.fn(async () => new Promise<never>(() => undefined));
    dbMocks.createDatabase.mockReturnValue({
      $client: { end: forcedEnd },
      close: gracefulClose,
    });

    const running = composeProductionSourceActionRuntime().archiveSource(
      "source-1",
      new Date("2026-08-28T12:00:00.000Z"),
    );
    let settled = false;
    void running.then(() => {
      settled = true;
    });
    for (let index = 0; index < 8; index += 1) await Promise.resolve();

    expect(settled).toBe(true);
    expect(forcedEnd).toHaveBeenCalledWith({ timeout: 0 });
    expect(gracefulClose).not.toHaveBeenCalled();
  });
});
