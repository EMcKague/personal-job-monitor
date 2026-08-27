import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  notFound: vi.fn(),
  readJobsPage: vi.fn(),
  readJobDetail: vi.fn(),
  readScanRuns: vi.fn(),
  readScanRunDetail: vi.fn(),
  readNotifications: vi.fn(),
}));

vi.mock("../../src/auth", () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock("../../src/server/queries/dashboard-runtime", () => ({
  readJobsPage: mocks.readJobsPage,
  readJobDetail: mocks.readJobDetail,
  readScanRuns: mocks.readScanRuns,
  readScanRunDetail: mocks.readScanRunDetail,
  readNotifications: mocks.readNotifications,
}));
vi.mock("next/navigation", () => ({ notFound: mocks.notFound }));

import JobDetailPage from "./jobs/[jobId]/page";
import JobsPage from "./jobs/page";
import NotificationsPage from "./notifications/page";
import ScanDetailPage from "./scans/[scanRunId]/page";
import ScansPage from "./scans/page";
import type { DashboardJobDetailView } from "../../src/server/queries/dashboard";

const JOB_ID = "00000000-0000-4000-8000-000000000001";
const SCAN_ID = "00000000-0000-4000-8000-000000000002";
const UNAUTHORIZED = new Error("unauthorized");
const NOT_FOUND = new Error("not found");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireAdmin.mockResolvedValue({ user: { email: "owner@example.com" } });
  mocks.notFound.mockImplementation(() => {
    throw NOT_FOUND;
  });
  mocks.readJobsPage.mockResolvedValue({
    jobs: { items: [], nextCursor: null },
    companies: [],
  });
  mocks.readJobDetail.mockResolvedValue(null);
  mocks.readScanRuns.mockResolvedValue({ items: [], nextCursor: null });
  mocks.readScanRunDetail.mockResolvedValue(null);
  mocks.readNotifications.mockResolvedValue({ items: [], nextCursor: null });
});

function observedThenable<T>(value: T, onRead: () => void): Promise<T> {
  return {
    then(onFulfilled, onRejected) {
      onRead();
      return Promise.resolve(value).then(onFulfilled, onRejected);
    },
  } as Promise<T>;
}

function jobDetail(overrides: Partial<DashboardJobDetailView> = {}): DashboardJobDetailView {
  return {
    id: JOB_ID,
    companyId: "00000000-0000-4000-8000-000000000003",
    companyName: "Goal Co",
    companyKind: "goal",
    sourceId: "00000000-0000-4000-8000-000000000004",
    sourceName: "Goal Co careers",
    title: "Software Engineer",
    titleFamily: "software-engineer",
    seniority: "mid",
    matchCategory: "apply_now",
    matchReasons: ["included:software-engineer"],
    locations: ["Denver, CO"],
    remoteStatus: "hybrid",
    applicationUrl: "https://careers.example.com/jobs/1",
    active: true,
    firstSeenAt: new Date("2026-08-20T12:00:00.000Z"),
    lastSeenAt: new Date("2026-08-26T12:00:00.000Z"),
    inactiveAt: null,
    compensationMin: null,
    compensationMax: null,
    compensationCurrency: null,
    compensationInterval: null,
    compensationText: null,
    descriptionHtml: "<p>Build software.</p>",
    descriptionText: "Build software.",
    minimumRequirements: [],
    preferredQualifications: [],
    qualificationConfidence: null,
    sourcePostedAt: null,
    sourceUpdatedAt: null,
    sourceValidThrough: null,
    versions: [],
    versionsTruncated: false,
    events: [],
    eventsTruncated: false,
    ...overrides,
  };
}

describe("Task 14 page authorization boundaries", () => {
  it.each([
    [
      "jobs",
      () => {
        let read = false;
        return {
          invoke: () =>
            JobsPage({
              searchParams: observedThenable({}, () => {
                read = true;
              }),
            }),
          wasRead: () => read,
        };
      },
    ],
    [
      "job detail",
      () => {
        let read = false;
        return {
          invoke: () =>
            JobDetailPage({
              params: observedThenable({ jobId: JOB_ID }, () => {
                read = true;
              }),
            }),
          wasRead: () => read,
        };
      },
    ],
    [
      "scans",
      () => {
        let read = false;
        return {
          invoke: () =>
            ScansPage({
              searchParams: observedThenable({}, () => {
                read = true;
              }),
            }),
          wasRead: () => read,
        };
      },
    ],
    [
      "scan detail",
      () => {
        let read = false;
        return {
          invoke: () =>
            ScanDetailPage({
              params: observedThenable({ scanRunId: SCAN_ID }, () => {
                read = true;
              }),
            }),
          wasRead: () => read,
        };
      },
    ],
    [
      "notifications",
      () => {
        let read = false;
        return {
          invoke: () =>
            NotificationsPage({
              searchParams: observedThenable({}, () => {
                read = true;
              }),
            }),
          wasRead: () => read,
        };
      },
    ],
  ] as const)(
    "authorizes %s before reading route input or composing a database client",
    async (_name, setup) => {
      mocks.requireAdmin.mockRejectedValueOnce(UNAUTHORIZED);
      const boundary = setup();

      await expect(boundary.invoke()).rejects.toBe(UNAUTHORIZED);

      expect(boundary.wasRead()).toBe(false);
      expect(mocks.readJobsPage).not.toHaveBeenCalled();
      expect(mocks.readJobDetail).not.toHaveBeenCalled();
      expect(mocks.readScanRuns).not.toHaveBeenCalled();
      expect(mocks.readScanRunDetail).not.toHaveBeenCalled();
      expect(mocks.readNotifications).not.toHaveBeenCalled();
      expect(mocks.notFound).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "job",
      () => JobDetailPage({ params: Promise.resolve({ jobId: "not-a-uuid" }) }),
      mocks.readJobDetail,
    ],
    [
      "scan",
      () => ScanDetailPage({ params: Promise.resolve({ scanRunId: "not-a-uuid" }) }),
      mocks.readScanRunDetail,
    ],
  ] as const)(
    "handles an invalid %s UUID as not found only after authorization",
    async (_name, invoke, read) => {
      const order: string[] = [];
      mocks.requireAdmin.mockImplementationOnce(async () => {
        order.push("auth");
        return { user: { email: "owner@example.com" } };
      });
      mocks.notFound.mockImplementationOnce(() => {
        order.push("not-found");
        throw NOT_FOUND;
      });

      await expect(invoke()).rejects.toBe(NOT_FOUND);

      expect(order).toEqual(["auth", "not-found"]);
      expect(read).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "job",
      () => JobDetailPage({ params: Promise.resolve({ jobId: JOB_ID }) }),
      mocks.readJobDetail,
    ],
    [
      "scan",
      () => ScanDetailPage({ params: Promise.resolve({ scanRunId: SCAN_ID }) }),
      mocks.readScanRunDetail,
    ],
  ] as const)(
    "resolves an unknown valid %s through the read model before not found",
    async (_name, invoke, read) => {
      await expect(invoke()).rejects.toBe(NOT_FOUND);
      expect(mocks.requireAdmin).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledTimes(1);
      expect(mocks.notFound).toHaveBeenCalledTimes(1);
    },
  );
});

describe("Task 14 page validation and operations rendering", () => {
  it("shows a stable job-filter validation state before SQL", async () => {
    const element = await JobsPage({
      searchParams: Promise.resolve({ active: ["true", "false"] }),
    });
    const html = renderToStaticMarkup(element);

    expect(html).toContain("Review the job filters and try again.");
    expect(html).toContain('role="alert"');
    expect(mocks.readJobsPage).not.toHaveBeenCalled();
  });

  it.each([
    [
      "scan",
      () => ScansPage({ searchParams: Promise.resolve({ cursor: "not base64!" }) }),
      mocks.readScanRuns,
    ],
    [
      "notification",
      () => NotificationsPage({ searchParams: Promise.resolve({ cursor: ["one", "two"] }) }),
      mocks.readNotifications,
    ],
  ] as const)(
    "shows a stable %s-history validation state before SQL",
    async (_name, invoke, read) => {
      const html = renderToStaticMarkup(await invoke());
      expect(html).toContain("The requested history page is invalid.");
      expect(html).toContain('role="alert"');
      expect(read).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "job",
      () => JobsPage({ searchParams: Promise.resolve({ cursor: "" }) }),
      mocks.readJobsPage,
      "Review the job filters and try again.",
    ],
    [
      "scan",
      () => ScansPage({ searchParams: Promise.resolve({ cursor: "" }) }),
      mocks.readScanRuns,
      "The requested history page is invalid.",
    ],
    [
      "notification",
      () => NotificationsPage({ searchParams: Promise.resolve({ cursor: "" }) }),
      mocks.readNotifications,
      "The requested history page is invalid.",
    ],
  ] as const)(
    "rejects an explicitly empty %s cursor before runtime composition",
    async (_name, invoke, read, message) => {
      const html = renderToStaticMarkup(await invoke());
      expect(html).toContain(message);
      expect(html).toContain('role="alert"');
      expect(read).not.toHaveBeenCalled();
    },
  );

  it("renders useful empty states with one h1 on each list page", async () => {
    for (const element of [
      await JobsPage({ searchParams: Promise.resolve({}) }),
      await ScansPage({ searchParams: Promise.resolve({}) }),
      await NotificationsPage({ searchParams: Promise.resolve({}) }),
    ]) {
      const html = renderToStaticMarkup(element);
      expect(html.match(/<h1/g)).toHaveLength(1);
      expect(html).toMatch(/No jobs match|No scan runs|No notifications/);
    }
  });

  it("renders an excluded goal-company job as excluded while retaining company context", async () => {
    mocks.readJobDetail.mockResolvedValueOnce(
      jobDetail({
        matchCategory: "excluded",
        matchReasons: ["excluded:contract"],
      }),
    );

    const html = renderToStaticMarkup(
      await JobDetailPage({ params: Promise.resolve({ jobId: JOB_ID }) }),
    );
    expect(html).toContain("Goal company");
    expect(html).toContain("<dt>Match</dt><dd>Excluded</dd>");
    expect(html).not.toContain("<dt>Match</dt><dd>Goal company</dd>");
  });

  it("renders an oversized application URL as unavailable at the job-detail boundary", async () => {
    const prefix = "https://careers.example.com/";
    const oversized = prefix + "x".repeat(2_049 - prefix.length);
    mocks.readJobDetail.mockResolvedValueOnce(jobDetail({ applicationUrl: oversized }));

    const html = renderToStaticMarkup(
      await JobDetailPage({ params: Promise.resolve({ jobId: JOB_ID }) }),
    );
    expect(html).toContain("Application link unavailable");
    expect(html).not.toContain(`href="${oversized}"`);
  });

  it("visibly distinguishes notification states and meaningful retry timing", async () => {
    mocks.readNotifications.mockResolvedValueOnce({
      nextCursor: "next-notifications",
      items: [
        {
          id: "00000000-0000-4000-8000-000000000010",
          type: "immediate",
          status: "pending",
          attempts: 1,
          nextAttemptAt: new Date("2026-08-27T13:00:00.000Z"),
          error: "Temporary provider failure",
          recipient: null,
          resendMessageId: null,
          scanRunId: SCAN_ID,
          jobIds: [JOB_ID],
          createdAt: new Date("2026-08-27T12:00:00.000Z"),
          sentAt: null,
        },
        {
          id: "00000000-0000-4000-8000-000000000011",
          type: "digest",
          status: "sending",
          attempts: 0,
          nextAttemptAt: null,
          error: null,
          recipient: "owner@example.com",
          resendMessageId: null,
          scanRunId: null,
          jobIds: [],
          createdAt: new Date("2026-08-27T11:00:00.000Z"),
          sentAt: null,
        },
        {
          id: "00000000-0000-4000-8000-000000000012",
          type: "digest",
          status: "delivered",
          attempts: 0,
          nextAttemptAt: null,
          error: null,
          recipient: "owner@example.com",
          resendMessageId: "resend-1",
          scanRunId: null,
          jobIds: [],
          createdAt: new Date("2026-08-27T10:00:00.000Z"),
          sentAt: new Date("2026-08-27T10:01:00.000Z"),
        },
        {
          id: "00000000-0000-4000-8000-000000000013",
          type: "immediate",
          status: "failed",
          attempts: 4,
          nextAttemptAt: null,
          error: "Terminal provider failure",
          recipient: "owner@example.com",
          resendMessageId: null,
          scanRunId: SCAN_ID,
          jobIds: [JOB_ID],
          createdAt: new Date("2026-08-27T09:00:00.000Z"),
          sentAt: null,
        },
      ],
    });

    const html = renderToStaticMarkup(
      await NotificationsPage({ searchParams: Promise.resolve({}) }),
    );
    expect(html).toContain("Pending");
    expect(html).toContain("Sending");
    expect(html).toContain("Delivered");
    expect(html).toContain("Terminal failed");
    expect(html).toContain("Next attempt");
    expect(html).toContain("resend-1");
    expect(html).toContain("Next page");
  });

  it("renders scan counts, completeness, duration, diagnostics, and missing outcomes", async () => {
    mocks.readScanRunDetail.mockResolvedValueOnce({
      id: SCAN_ID,
      runtime: "github_actions",
      trigger: "manual",
      slot: "morning-scan",
      localDate: "2026-08-27",
      status: "partial",
      startedAt: new Date("2026-08-27T12:00:00.000Z"),
      finishedAt: new Date("2026-08-27T12:01:00.000Z"),
      durationMs: 60_000,
      expectedSources: 2,
      completedSources: 1,
      sourcesSucceeded: 0,
      sourcesFailed: 2,
      missingOutcomeCount: 1,
      outcomes: [
        {
          id: "00000000-0000-4000-8000-000000000020",
          sourceId: "00000000-0000-4000-8000-000000000021",
          sourceName: "Acme careers",
          companyName: "Acme",
          adapterType: "playwright",
          status: "warning",
          complete: false,
          startedAt: new Date("2026-08-27T12:00:00.000Z"),
          finishedAt: new Date("2026-08-27T12:00:45.000Z"),
          durationMs: 45_000,
          observedCount: 2,
          diagnostics: [{ category: "pagination_incomplete", message: "Stopped after page 2." }],
          diagnosticsTruncated: true,
        },
      ],
    });

    const html = renderToStaticMarkup(
      await ScanDetailPage({ params: Promise.resolve({ scanRunId: SCAN_ID }) }),
    );
    expect(html.match(/<h1/g)).toHaveLength(1);
    expect(html).toContain("Partial");
    expect(html).toContain("Expected sources");
    expect(html).toContain("Missing outcomes");
    expect(html).toContain("Incomplete");
    expect(html).toContain("45.0 s");
    expect(html).toContain("pagination incomplete");
    expect(html).toContain("Stopped after page 2.");
    expect(html).toContain(
      "Additional diagnostic entries were omitted; only the first 100 are shown.",
    );
    expect(html).toContain("Source outcomes for this scan");
  });
});
