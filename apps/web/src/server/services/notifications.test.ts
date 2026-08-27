import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EmailDeliveryError, type EmailMessage, type EmailSender } from "@job-monitor/email";
import {
  claimOutbox,
  companies,
  completeScanRun,
  createCompany,
  createDatabase,
  createScanRun,
  createSource,
  jobEvents,
  jobs,
  materializeOutboxMessage,
  notificationOutbox,
  notifications,
  recordSourceScan,
  type Database,
} from "@job-monitor/db";
import { applyMigrations, testDb, truncateAll } from "../../../../../scripts/test-database";
import { finalizeImmediateBatch, processNotificationOutbox } from "./notifications";

const finishedAt = new Date("2026-08-26T18:00:00.000Z");

beforeAll(applyMigrations);
beforeEach(async () => {
  await truncateAll();
  process.env.RESEND_FROM = "Job Watch <jobs@example.com>";
  process.env.NOTIFICATION_EMAIL = "owner@example.com";
  process.env.APP_URL = "https://monitor.example.com";
});
afterAll(() => testDb.close());

async function createRunWithDiscoveredJobs(
  entries: Array<{ company: string; kind: "standard" | "goal"; category: "apply_now" | "goal" }>,
) {
  const { run } = await createScanRun(testDb, {
    idempotencyKey: `scan:${entries.map(({ company }) => company).join(":")}`,
    runtime: "vercel",
    trigger: "schedule",
    startedAt: new Date(finishedAt.getTime() - 60_000),
    expectedSources: entries.length,
  });
  const jobIds: string[] = [];
  for (const [index, entry] of entries.entries()) {
    const company = await createCompany(testDb, { name: entry.company, kind: entry.kind });
    const source = await createSource(testDb, {
      companyId: company.id,
      name: `${entry.company} jobs`,
      url: `https://jobs.example.com/${index}`,
      adapterType: "greenhouse",
      runtime: "vercel",
    });
    const sourceScan = await recordSourceScan(testDb, {
      scanRunId: run.id,
      sourceId: source.id,
      adapterType: "greenhouse",
      startedAt: new Date(finishedAt.getTime() - 30_000),
      finishedAt,
      durationMs: 30_000,
      observedCount: 1,
      complete: true,
      status: "healthy",
      diagnostics: [],
    });
    const [job] = await testDb
      .insert(jobs)
      .values({
        sourceId: source.id,
        companyId: company.id,
        sourceJobId: `job-${index}`,
        canonicalUrl: `https://jobs.example.com/${index}/apply`,
        title: `Software Engineer ${index + 1}`,
        titleFamily: "software_engineer",
        seniority: index === 0 ? "mid-level" : "senior",
        matchCategory: entry.category,
        locations: [{ label: "Denver, CO", city: "Denver", region: "CO", country: "US" }],
        remoteStatus: "hybrid",
        compensationText: "$140,000–$170,000",
        minimumRequirements: ["TypeScript"],
        preferredQualifications: ["PostgreSQL"],
        contentHash: `hash-${index}`,
      })
      .returning({ id: jobs.id });
    if (!job) throw new Error("job fixture was not inserted");
    jobIds.push(job.id);
    await testDb.insert(jobEvents).values({
      scanRunId: run.id,
      sourceScanId: sourceScan.id,
      jobId: job.id,
      eventType: "discovered",
      matchCategory: entry.category,
      createdAt: finishedAt,
    });
  }
  await completeScanRun(testDb, {
    id: run.id,
    status: "complete",
    finishedAt,
    summary: {},
  });
  return { scanRunId: run.id, jobIds };
}

function pauseAfterCommittedTransaction(db: Database, transactionNumber: number) {
  let transactionCount = 0;
  let release!: () => void;
  let reached!: () => void;
  const releasePromise = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reachedPromise = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const pausedDb = new Proxy(db, {
    get(target, property, receiver) {
      if (property !== "transaction") return Reflect.get(target, property, receiver);
      return async (...args: unknown[]) => {
        const result = await Reflect.apply(target.transaction, target, args);
        transactionCount += 1;
        if (transactionCount === transactionNumber) {
          reached();
          await releasePromise;
        }
        return result;
      };
    },
  }) as Database;
  return { db: pausedDb, reached: reachedPromise, release };
}

function createPeerDatabase() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is required");
  return createDatabase(url);
}

function processAt(
  db: Database,
  sender: EmailSender,
  now: Date,
  preSendNow = now,
): ReturnType<typeof processNotificationOutbox> {
  return processNotificationOutbox(db, sender, now, () => preSendNow);
}

describe("finalizeImmediateBatch", () => {
  it("queues one deterministic batch for sorted discovered apply-now jobs", async () => {
    const fixture = await createRunWithDiscoveredJobs([
      { company: "Zeta", kind: "standard", category: "apply_now" },
      { company: "Alpha", kind: "standard", category: "apply_now" },
      { company: "Dream Co", kind: "goal", category: "goal" },
    ]);

    await finalizeImmediateBatch(testDb, fixture.scanRunId);
    await finalizeImmediateBatch(testDb, fixture.scanRunId);

    const rows = await testDb.select().from(notificationOutbox);
    const sortedIds = fixture.jobIds.slice(0, 2).sort();
    const digest = createHash("sha256").update(sortedIds.join(",")).digest("hex");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: "immediate",
      idempotencyKey: `immediate:${fixture.scanRunId}:${digest}`,
      payload: { scanRunId: fixture.scanRunId, jobIds: sortedIds },
    });
  });

  it("does not queue an immediate batch for goal jobs", async () => {
    const fixture = await createRunWithDiscoveredJobs([
      { company: "Only Goal", kind: "goal", category: "goal" },
    ]);

    await finalizeImmediateBatch(testDb, fixture.scanRunId);

    expect(await testDb.select().from(notificationOutbox)).toHaveLength(0);
  });

  it("ignores updated and reactivated apply-now events", async () => {
    const fixture = await createRunWithDiscoveredJobs([
      { company: "Existing", kind: "standard", category: "apply_now" },
    ]);
    await testDb.update(jobEvents).set({ eventType: "updated" });

    await finalizeImmediateBatch(testDb, fixture.scanRunId);

    expect(await testDb.select().from(notificationOutbox)).toHaveLength(0);
  });
});

describe("processNotificationOutbox", () => {
  it("records a successful delivery with the exact Resend message ID", async () => {
    const fixture = await createRunWithDiscoveredJobs([
      { company: "Delivered Co", kind: "standard", category: "apply_now" },
    ]);
    await finalizeImmediateBatch(testDb, fixture.scanRunId);
    const send = vi.fn(async () => ({ messageId: "email_delivered" }));

    await expect(processAt(testDb, { send }, finishedAt)).resolves.toEqual({
      claimed: 1,
      delivered: 1,
      failed: 0,
    });

    expect(await testDb.select().from(notificationOutbox)).toMatchObject([
      { status: "delivered", attempts: 0, claimToken: null, lockedUntil: null },
    ]);
    expect(await testDb.select().from(notifications)).toMatchObject([
      {
        scanRunId: fixture.scanRunId,
        jobIds: fixture.jobIds,
        type: "immediate",
        recipient: "owner@example.com",
        status: "delivered",
        resendMessageId: "email_delivered",
        errorMessage: null,
        sentAt: finishedAt,
      },
    ]);
  });

  it("uses stable email content and the required retry schedule before stopping after five attempts", async () => {
    const fixture = await createRunWithDiscoveredJobs([
      { company: "Retry Co", kind: "standard", category: "apply_now" },
    ]);
    await finalizeImmediateBatch(testDb, fixture.scanRunId);
    const sent: EmailMessage[] = [];
    const sender = {
      send: vi.fn(async (message: EmailMessage) => {
        sent.push(message);
        throw new Error("temporary outage");
      }),
    };
    const attempts = [
      finishedAt,
      new Date(finishedAt.getTime() + 5 * 60_000),
      new Date(finishedAt.getTime() + 35 * 60_000),
      new Date(finishedAt.getTime() + 155 * 60_000),
      new Date(finishedAt.getTime() + 875 * 60_000),
    ];
    const delays = [5, 30, 120, 720];

    for (const [index, now] of attempts.entries()) {
      await expect(processAt(testDb, sender, now)).resolves.toEqual({
        claimed: 1,
        delivered: 0,
        failed: 1,
      });
      const [row] = await testDb.select().from(notificationOutbox);
      expect(row?.attempts).toBe(index + 1);
      if (index < delays.length) {
        expect(row?.status).toBe("pending");
        expect(row?.nextAttemptAt).toEqual(new Date(now.getTime() + delays[index]! * 60_000));
      } else {
        expect(row?.status).toBe("failed");
      }
      expect(row?.claimToken).toBeNull();
      expect(row?.lockedUntil).toBeNull();
    }

    expect(sent).toHaveLength(5);
    expect(sent.slice(1)).toEqual(Array(4).fill(sent[0]));
    expect(await processAt(testDb, sender, new Date("2026-08-28T18:00:00Z"))).toEqual({
      claimed: 0,
      delivered: 0,
      failed: 0,
    });
    expect(await testDb.select().from(notifications)).toMatchObject([
      { status: "failed", errorMessage: "temporary outage", resendMessageId: null },
    ]);
  });

  it("persists the complete message before send and reuses it after mutable data and config change", async () => {
    const fixture = await createRunWithDiscoveredJobs([
      { company: "Snapshot Co", kind: "standard", category: "apply_now" },
    ]);
    await finalizeImmediateBatch(testDb, fixture.scanRunId);
    const sent: EmailMessage[] = [];
    const sender = {
      send: vi.fn(async (message: EmailMessage) => {
        const [row] = await testDb.select().from(notificationOutbox);
        expect(row?.materializedMessage).toEqual(message);
        sent.push(message);
        if (sent.length === 1) throw new Error("ambiguous network failure");
        return { messageId: "email_snapshot" };
      }),
    };

    await processAt(testDb, sender, finishedAt);
    await testDb.update(jobs).set({ title: "Mutated title" });
    await testDb.update(companies).set({ name: "Mutated company" });
    process.env.RESEND_FROM = "Changed Sender <changed@example.com>";
    process.env.NOTIFICATION_EMAIL = "changed-recipient@example.com";
    process.env.APP_URL = "https://changed.example.com";

    await processAt(testDb, sender, new Date(finishedAt.getTime() + 5 * 60_000));

    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[1]?.idempotencyKey).toMatch(/^immediate:/);
    expect(await testDb.select().from(notifications)).toMatchObject([
      { status: "delivered", recipient: "owner@example.com", resendMessageId: "email_snapshot" },
    ]);
  });

  it("reuses a crash-surviving snapshot after claim expiry without reading mutable config or jobs", async () => {
    const fixture = await createRunWithDiscoveredJobs([
      { company: "Crash Co", kind: "standard", category: "apply_now" },
    ]);
    await finalizeImmediateBatch(testDb, fixture.scanRunId);
    const [claimed] = await claimOutbox(testDb, finishedAt, 1);
    if (!claimed?.claimToken) throw new Error("expected claimed outbox");
    const snapshot: EmailMessage = {
      from: "Original <original@example.com>",
      to: "original-recipient@example.com",
      subject: "Crash-safe message",
      html: "<p>Crash-safe</p>",
      text: "Crash-safe",
      idempotencyKey: claimed.idempotencyKey,
    };
    await materializeOutboxMessage(testDb, {
      id: claimed.id,
      claimToken: claimed.claimToken,
      message: snapshot,
      materializedAt: finishedAt,
    });
    await testDb.update(jobs).set({ title: "Changed after crash" });
    delete process.env.RESEND_FROM;
    delete process.env.NOTIFICATION_EMAIL;
    delete process.env.APP_URL;
    const send = vi.fn(async () => ({ messageId: "email_reclaimed" }));

    await processAt(testDb, { send }, new Date(finishedAt.getTime() + 300_001));

    expect(send).toHaveBeenCalledWith(snapshot);
    expect(await testDb.select().from(notifications)).toMatchObject([
      { status: "delivered", recipient: snapshot.to, resendMessageId: "email_reclaimed" },
    ]);
  });

  it("does not send or record failure when a preexisting snapshot claim is reclaimed", async () => {
    const fixture = await createRunWithDiscoveredJobs([
      { company: "Stale Snapshot Co", kind: "standard", category: "apply_now" },
    ]);
    await finalizeImmediateBatch(testDb, fixture.scanRunId);
    const [initialClaim] = await claimOutbox(testDb, finishedAt, 1);
    if (!initialClaim?.claimToken) throw new Error("expected initial outbox claim");
    const snapshot: EmailMessage = {
      from: "Original <original@example.com>",
      to: "original-recipient@example.com",
      subject: "Already materialized",
      html: "<p>Already materialized</p>",
      text: "Already materialized",
      idempotencyKey: initialClaim.idempotencyKey,
    };
    await materializeOutboxMessage(testDb, {
      id: initialClaim.id,
      claimToken: initialClaim.claimToken,
      message: snapshot,
      materializedAt: finishedAt,
    });

    const workerNow = new Date(finishedAt.getTime() + 300_001);
    const paused = pauseAfterCommittedTransaction(testDb, 1);
    const peer = createPeerDatabase();
    const send = vi.fn(async () => ({ messageId: "must_not_send" }));
    try {
      const processing = processAt(paused.db, { send }, workerNow);
      await paused.reached;
      const [newOwner] = await claimOutbox(peer, new Date(workerNow.getTime() + 300_001), 1);
      if (!newOwner?.claimToken) throw new Error("expected reclaimed outbox claim");
      paused.release();

      await expect(processing).resolves.toEqual({ claimed: 1, delivered: 0, failed: 0 });
      expect(send).not.toHaveBeenCalled();
      expect(await testDb.select().from(notificationOutbox)).toMatchObject([
        {
          status: "sending",
          claimToken: newOwner.claimToken,
          attempts: 0,
          materializedMessage: snapshot,
        },
      ]);
      expect(await testDb.select().from(notifications)).toHaveLength(0);
    } finally {
      paused.release();
      await peer.close();
    }
  });

  it("fences a newly materialized snapshot again before calling the sender", async () => {
    const fixture = await createRunWithDiscoveredJobs([
      { company: "New Snapshot Fence Co", kind: "standard", category: "apply_now" },
    ]);
    await finalizeImmediateBatch(testDb, fixture.scanRunId);
    const paused = pauseAfterCommittedTransaction(testDb, 2);
    const peer = createPeerDatabase();
    const send = vi.fn(async () => ({ messageId: "must_not_send" }));
    try {
      const processing = processAt(paused.db, { send }, finishedAt);
      await paused.reached;
      const [newOwner] = await claimOutbox(peer, new Date(finishedAt.getTime() + 300_001), 1);
      if (!newOwner?.claimToken) throw new Error("expected reclaimed outbox claim");
      paused.release();

      await expect(processing).resolves.toEqual({ claimed: 1, delivered: 0, failed: 0 });
      expect(send).not.toHaveBeenCalled();
      const [stored] = await testDb.select().from(notificationOutbox);
      expect(stored).toMatchObject({
        status: "sending",
        claimToken: newOwner.claimToken,
        attempts: 0,
      });
      expect(stored?.materializedMessage).not.toBeNull();
      expect(await testDb.select().from(notifications)).toHaveLength(0);
    } finally {
      paused.release();
      await peer.close();
    }
  });

  it("does not send when the server clock reaches the claim expiry before renewal", async () => {
    const fixture = await createRunWithDiscoveredJobs([
      { company: "Expired Before Send Co", kind: "standard", category: "apply_now" },
    ]);
    await finalizeImmediateBatch(testDb, fixture.scanRunId);
    const send = vi.fn(async () => ({ messageId: "must_not_send" }));

    await expect(
      processAt(testDb, { send }, finishedAt, new Date(finishedAt.getTime() + 300_000)),
    ).resolves.toEqual({ claimed: 1, delivered: 0, failed: 0 });

    expect(send).not.toHaveBeenCalled();
    expect(await testDb.select().from(notificationOutbox)).toMatchObject([
      { status: "sending", attempts: 0 },
    ]);
    expect(await testDb.select().from(notifications)).toHaveLength(0);
  });

  it("fails a malformed persisted snapshot visibly without invoking the sender", async () => {
    await testDb.insert(notificationOutbox).values({
      type: "digest",
      idempotencyKey: "digest:malformed-snapshot",
      payload: {},
      materializedMessage: { from: 42, idempotencyKey: "digest:malformed-snapshot" },
      nextAttemptAt: finishedAt,
      createdAt: finishedAt,
      updatedAt: finishedAt,
    });
    const send = vi.fn(async () => ({ messageId: "must_not_send" }));

    await expect(processAt(testDb, { send }, finishedAt)).resolves.toEqual({
      claimed: 1,
      delivered: 0,
      failed: 1,
    });

    expect(send).not.toHaveBeenCalled();
    expect(await testDb.select().from(notificationOutbox)).toMatchObject([
      { status: "pending", attempts: 1, lastError: expect.stringMatching(/email message/i) },
    ]);
    expect(await testDb.select().from(notifications)).toMatchObject([
      { status: "failed", errorMessage: expect.stringMatching(/email message/i) },
    ]);
  });

  it("reuses a byte-identical digest message after a retryable failure and config mutation", async () => {
    await testDb.insert(notificationOutbox).values({
      type: "digest",
      idempotencyKey: "digest:2026-08-26-snapshot",
      payload: {
        generatedAt: finishedAt.toISOString(),
        window: {
          from: new Date(finishedAt.getTime() - 86_400_000).toISOString(),
          to: finishedAt.toISOString(),
          denverLocalDate: "2026-08-26",
        },
        applyNowJobs: [],
        goalJobs: [],
        inactivatedJobs: [],
        sourceHealth: {
          healthy: 0,
          warning: 0,
          failing: 0,
          unsupported: 0,
          policy_blocked: 0,
          cost_blocked: 0,
          paused: 0,
        },
        unhealthySources: [],
        dashboardUrl: "https://monitor.example.com",
      },
      nextAttemptAt: finishedAt,
      createdAt: finishedAt,
      updatedAt: finishedAt,
    });
    const sent: EmailMessage[] = [];
    const sender = {
      send: vi.fn(async (message: EmailMessage) => {
        sent.push(message);
        if (sent.length === 1) throw new Error("ambiguous digest failure");
        return { messageId: "email_digest_snapshot" };
      }),
    };

    await processAt(testDb, sender, finishedAt);
    process.env.RESEND_FROM = "Changed Digest <changed@example.com>";
    process.env.NOTIFICATION_EMAIL = "changed-digest@example.com";
    process.env.APP_URL = "https://changed.example.com";
    await processAt(testDb, sender, new Date(finishedAt.getTime() + 5 * 60_000));

    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[1]?.idempotencyKey).toBe("digest:2026-08-26-snapshot");
  });

  it("keeps a mismatched-payload 409 terminal and visible in notification history", async () => {
    const fixture = await createRunWithDiscoveredJobs([
      { company: "Terminal Co", kind: "standard", category: "apply_now" },
    ]);
    await finalizeImmediateBatch(testDb, fixture.scanRunId);
    const sender = {
      send: vi.fn(async () => {
        throw new EmailDeliveryError({
          message: "same key used with a different payload",
          code: "invalid_idempotent_request",
          statusCode: 409,
          retryable: false,
        });
      }),
    };

    await processAt(testDb, sender, finishedAt);

    expect(await testDb.select().from(notificationOutbox)).toMatchObject([
      { status: "failed", attempts: 1, lastError: "same key used with a different payload" },
    ]);
    expect(await testDb.select().from(notifications)).toMatchObject([
      { status: "failed", errorMessage: "same key used with a different payload" },
    ]);
  });

  it("claims at most ten due records in one bounded pass", async () => {
    for (let index = 0; index < 11; index += 1) {
      await testDb.insert(notificationOutbox).values({
        type: "digest",
        idempotencyKey: `digest:bounded-${index}`,
        payload: {
          generatedAt: finishedAt.toISOString(),
          window: {
            from: new Date(finishedAt.getTime() - 86_400_000).toISOString(),
            to: finishedAt.toISOString(),
            denverLocalDate: `bounded-${index}`,
          },
          applyNowJobs: [],
          goalJobs: [],
          inactivatedJobs: [],
          sourceHealth: {
            healthy: 0,
            warning: 0,
            failing: 0,
            unsupported: 0,
            policy_blocked: 0,
            cost_blocked: 0,
            paused: 0,
          },
          unhealthySources: [],
          dashboardUrl: "https://monitor.example.com",
        },
        nextAttemptAt: finishedAt,
      });
    }
    const sender = { send: vi.fn(async () => ({ messageId: "email_bounded" })) };

    const summary = await processAt(testDb, sender, finishedAt);

    expect(summary).toEqual({ claimed: 10, delivered: 10, failed: 0 });
    expect(sender.send).toHaveBeenCalledTimes(10);
    expect(
      (await testDb.select().from(notificationOutbox)).filter(({ status }) => status === "pending"),
    ).toHaveLength(1);
  });
});
