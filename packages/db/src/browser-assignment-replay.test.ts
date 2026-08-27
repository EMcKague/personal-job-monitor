import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applyMigrations, testDb, truncateAll } from "../../../scripts/test-database";
import { createDatabase, type Database } from "./client";
import * as sourceRepository from "./company-source-repository";
import {
  createCompany,
  createSource,
  leaseSources,
  updateSource,
  type SourceWithCompany,
} from "./company-source-repository";
import { completeScanRun, createScanRun, recordSourceScan } from "./scan-repository";
import { scanRuns, sources } from "./schema";

const now = new Date("2026-08-26T12:00:00.000Z");

type ReplayBrowserAssignments = (
  db: Database,
  input: {
    scanRunId: string;
    requestedSourceId?: string;
    limit: number;
    now: Date;
    leaseMs: number;
  },
) => Promise<SourceWithCompany[]>;

function replayBrowserAssignments(
  db: Database,
  input: Parameters<ReplayBrowserAssignments>[1],
): ReturnType<ReplayBrowserAssignments> {
  const replay = (sourceRepository as Record<string, unknown>)["replayBrowserSourceAssignments"];
  if (typeof replay !== "function") throw new Error("replayBrowserSourceAssignments is missing");
  return (replay as ReplayBrowserAssignments)(db, input);
}

function peerDatabase(): Database {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is required");
  return createDatabase(url);
}

async function browserSource(name: string) {
  const company = await createCompany(testDb, { name, kind: "standard" });
  return createSource(testDb, {
    companyId: company.id,
    name: `${name} jobs`,
    url: `https://example.com/${name.toLowerCase().replaceAll(" ", "-")}`,
    adapterType: "playwright",
    runtime: "github_actions",
  });
}

async function browserRun(key: string) {
  return (
    await createScanRun(testDb, {
      idempotencyKey: key,
      runtime: "github_actions",
      trigger: "schedule",
      slot: "morning-scan",
      localDate: "2026-08-26",
      startedAt: now,
      expectedSources: 0,
    })
  ).run;
}

async function assignedFixture(leaseMs = 300_000) {
  const first = await browserSource("Replay First");
  const second = await browserSource("Replay Second");
  const unrelated = await browserSource("Replay Unrelated");
  const run = await browserRun("browser:morning-scan:2026-08-26");
  const assigned = await leaseSources(testDb, {
    runtime: "github_actions",
    scanRunId: run.id,
    limit: 2,
    now,
    leaseMs,
  });
  return { run, first, second, unrelated, assigned };
}

beforeAll(applyMigrations);
beforeEach(truncateAll);
afterAll(() => testDb.close());

describe("replayBrowserSourceAssignments", () => {
  it("replays the same outstanding assignments without leasing unrelated work or rewriting counts", async () => {
    const { run, unrelated, assigned } = await assignedFixture();
    const replayed = await replayBrowserAssignments(testDb, {
      scanRunId: run.id,
      limit: 100,
      now: new Date(now.getTime() + 60_000),
      leaseMs: 300_000,
    });

    expect(replayed.map(({ id }) => id).sort()).toEqual(assigned.map(({ id }) => id).sort());
    const [storedRun] = await testDb.select().from(scanRuns).where(eq(scanRuns.id, run.id));
    const [storedUnrelated] = await testDb
      .select()
      .from(sources)
      .where(eq(sources.id, unrelated.id));
    expect(storedRun?.expectedSources).toBe(2);
    expect(storedUnrelated?.leaseOwner).toBeNull();
  });

  it("honors a requested source only when it is already outstanding for the run", async () => {
    const { run, unrelated, assigned } = await assignedFixture();
    const requested = assigned[1]!;

    await expect(
      replayBrowserAssignments(testDb, {
        scanRunId: run.id,
        requestedSourceId: requested.id,
        limit: 100,
        now,
        leaseMs: 300_000,
      }),
    ).resolves.toMatchObject([{ id: requested.id }]);
    await expect(
      replayBrowserAssignments(testDb, {
        scanRunId: run.id,
        requestedSourceId: unrelated.id,
        limit: 100,
        now,
        leaseMs: 300_000,
      }),
    ).resolves.toEqual([]);
  });

  it("excludes completed and newly ineligible sources without lowering expected_sources", async () => {
    const { run, assigned } = await assignedFixture();
    const completed = assigned[0]!;
    const paused = assigned[1]!;
    await recordSourceScan(testDb, {
      scanRunId: run.id,
      sourceId: completed.id,
      adapterType: completed.adapterType,
      startedAt: now,
      finishedAt: new Date(now.getTime() + 1_000),
      durationMs: 1_000,
      observedCount: 0,
      complete: true,
      status: "healthy",
      diagnostics: [],
    });
    await updateSource(testDb, paused.id, { status: "paused" });

    await expect(
      replayBrowserAssignments(testDb, {
        scanRunId: run.id,
        limit: 100,
        now: new Date(now.getTime() + 2_000),
        leaseMs: 300_000,
      }),
    ).resolves.toEqual([]);
    const [storedRun] = await testDb.select().from(scanRuns).where(eq(scanRuns.id, run.id));
    expect(storedRun?.expectedSources).toBe(2);
  });

  it("renews an expired lease only while the source is still owned by the run", async () => {
    const { run, assigned } = await assignedFixture(1_000);
    const replayedAt = new Date(now.getTime() + 2_000);

    const replayed = await replayBrowserAssignments(testDb, {
      scanRunId: run.id,
      limit: 100,
      now: replayedAt,
      leaseMs: 300_000,
    });

    expect(replayed.map(({ id }) => id).sort()).toEqual(assigned.map(({ id }) => id).sort());
    const stored = await testDb.select().from(sources).where(eq(sources.leaseOwner, run.id));
    expect(stored).toHaveLength(2);
    expect(
      stored.every(
        ({ leaseExpiresAt }) => leaseExpiresAt?.getTime() === replayedAt.getTime() + 300_000,
      ),
    ).toBe(true);
  });

  it("cannot steal an expired source after another run has reclaimed it", async () => {
    const { run, assigned } = await assignedFixture(1_000);
    const reclaimed = assigned[0]!;
    const winner = await browserRun("browser:manual:reclaim-winner");
    const reclaimedAt = new Date(now.getTime() + 2_000);
    await leaseSources(testDb, {
      runtime: "github_actions",
      scanRunId: winner.id,
      requestedSourceId: reclaimed.id,
      limit: 1,
      now: reclaimedAt,
      leaseMs: 300_000,
    });

    const replayed = await replayBrowserAssignments(testDb, {
      scanRunId: run.id,
      requestedSourceId: reclaimed.id,
      limit: 100,
      now: new Date(reclaimedAt.getTime() + 1_000),
      leaseMs: 300_000,
    });

    expect(replayed).toEqual([]);
    const [stored] = await testDb.select().from(sources).where(eq(sources.id, reclaimed.id));
    expect(stored?.leaseOwner).toBe(winner.id);
  });

  it("serializes concurrent duplicate replays and leaves a terminal run untouched", async () => {
    const { run, assigned } = await assignedFixture(1_000);
    const peer = peerDatabase();
    const replayedAt = new Date(now.getTime() + 2_000);
    try {
      const duplicates = await Promise.all([
        replayBrowserAssignments(testDb, {
          scanRunId: run.id,
          limit: 100,
          now: replayedAt,
          leaseMs: 300_000,
        }),
        replayBrowserAssignments(peer, {
          scanRunId: run.id,
          limit: 100,
          now: replayedAt,
          leaseMs: 300_000,
        }),
      ]);
      expect(duplicates.map((rows) => rows.map(({ id }) => id).sort())).toEqual([
        assigned.map(({ id }) => id).sort(),
        assigned.map(({ id }) => id).sort(),
      ]);

      await completeScanRun(testDb, {
        id: run.id,
        status: "failed",
        finishedAt: new Date(replayedAt.getTime() + 1_000),
        summary: {},
      });
      const before = await testDb.select().from(sources).where(eq(sources.leaseOwner, run.id));
      await expect(
        replayBrowserAssignments(peer, {
          scanRunId: run.id,
          limit: 100,
          now: new Date(replayedAt.getTime() + 2_000),
          leaseMs: 300_000,
        }),
      ).resolves.toEqual([]);
      const after = await testDb.select().from(sources).where(eq(sources.leaseOwner, run.id));
      expect(after).toEqual(before);
    } finally {
      await peer.close();
    }
  });
});
