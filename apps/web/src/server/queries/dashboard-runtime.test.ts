import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createDatabase: vi.fn(),
  close: vi.fn(),
  listDashboardJobs: vi.fn(),
  listDashboardCompanies: vi.fn(),
  getDashboardJob: vi.fn(),
  listScanRuns: vi.fn(),
  getScanRunDetail: vi.fn(),
  listNotifications: vi.fn(),
}));

vi.mock("@job-monitor/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@job-monitor/db")>()),
  createDatabase: mocks.createDatabase,
}));
vi.mock("./dashboard", () => ({
  listDashboardJobs: mocks.listDashboardJobs,
  listDashboardCompanies: mocks.listDashboardCompanies,
  getDashboardJob: mocks.getDashboardJob,
  listScanRuns: mocks.listScanRuns,
  getScanRunDetail: mocks.getScanRunDetail,
  listNotifications: mocks.listNotifications,
}));

import {
  readJobDetail,
  readJobsPage,
  readNotifications,
  readScanRunDetail,
  readScanRuns,
} from "./dashboard-runtime";

const database = { close: mocks.close };
const previousDatabaseUrl = process.env.DATABASE_URL;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.DATABASE_URL = "postgresql://dashboard-only";
  mocks.createDatabase.mockReturnValue(database);
  mocks.listDashboardJobs.mockResolvedValue({ items: [], nextCursor: null });
  mocks.listDashboardCompanies.mockResolvedValue([]);
  mocks.getDashboardJob.mockResolvedValue(null);
  mocks.listScanRuns.mockResolvedValue({ items: [], nextCursor: null });
  mocks.getScanRunDetail.mockResolvedValue(null);
  mocks.listNotifications.mockResolvedValue({ items: [], nextCursor: null });
  mocks.close.mockResolvedValue(undefined);
});

afterEach(() => {
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
});

describe("Task 14 dashboard runtime", () => {
  it("uses one database client for the jobs and company-option page operation", async () => {
    const filters = { query: "platform" };

    await expect(readJobsPage(filters)).resolves.toEqual({
      jobs: { items: [], nextCursor: null },
      companies: [],
    });

    expect(mocks.createDatabase).toHaveBeenCalledTimes(1);
    expect(mocks.createDatabase).toHaveBeenCalledWith("postgresql://dashboard-only");
    expect(mocks.listDashboardJobs).toHaveBeenCalledWith(database, filters);
    expect(mocks.listDashboardCompanies).toHaveBeenCalledWith(database);
    expect(mocks.close).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["job", () => readJobDetail("00000000-0000-4000-8000-000000000001"), mocks.getDashboardJob],
    ["scan list", () => readScanRuns(undefined), mocks.listScanRuns],
    [
      "scan detail",
      () => readScanRunDetail("00000000-0000-4000-8000-000000000002"),
      mocks.getScanRunDetail,
    ],
    ["notifications", () => readNotifications(undefined), mocks.listNotifications],
  ] as const)(
    "closes its database client after a successful %s operation",
    async (_name, run, query) => {
      await run();
      expect(query).toHaveBeenCalledTimes(1);
      expect(mocks.createDatabase).toHaveBeenCalledTimes(1);
      expect(mocks.close).toHaveBeenCalledTimes(1);
    },
  );

  it("closes its database client in finally when a dashboard query fails", async () => {
    const failure = new Error("query failed");
    mocks.getDashboardJob.mockRejectedValueOnce(failure);

    await expect(readJobDetail("00000000-0000-4000-8000-000000000001")).rejects.toBe(failure);

    expect(mocks.close).toHaveBeenCalledTimes(1);
  });
});
