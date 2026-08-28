import {
  EmailDeliveryError,
  parseEmailMessage,
  renderDailyDigestEmail,
  renderImmediateMatchesEmail,
  type DailyDigestEmailProps,
  type EmailMessage,
  type EmailSender,
} from "@job-monitor/email";
import {
  claimOutbox,
  enqueueOutbox,
  immediateOutboxDetails,
  materializeOutboxMessage,
  OutboxClaimLostError,
  recordOutboxDelivered,
  recordOutboxFailed,
  renewOutboxClaimForSend,
  type Database,
  type OutboxRecord,
} from "@job-monitor/db";
import { loadEmailJobs } from "./email-job-view";

export type OutboxProcessSummary = { claimed: number; delivered: number; failed: number };

type ImmediatePayload = { scanRunId: string; jobIds: string[] };

const RETRY_DELAYS_MS = [5 * 60_000, 30 * 60_000, 2 * 60 * 60_000, 12 * 60 * 60_000];

function requiredEnv(name: "RESEND_FROM" | "NOTIFICATION_EMAIL" | "APP_URL"): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required to process notification outbox`);
  return value.replace(/\/$/, "");
}

function deliveryConfig(): { from: string; to: string; appUrl: string } {
  return {
    from: requiredEnv("RESEND_FROM"),
    to: requiredEnv("NOTIFICATION_EMAIL"),
    appUrl: requiredEnv("APP_URL"),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function immediatePayload(value: Record<string, unknown>): ImmediatePayload {
  if (
    typeof value.scanRunId !== "string" ||
    !Array.isArray(value.jobIds) ||
    !value.jobIds.every((id) => typeof id === "string")
  ) {
    throw new Error("invalid immediate outbox payload");
  }
  return { scanRunId: value.scanRunId, jobIds: value.jobIds };
}

function digestPayload(value: Record<string, unknown>): DailyDigestEmailProps {
  if (
    typeof value.generatedAt !== "string" ||
    typeof value.dashboardUrl !== "string" ||
    !isRecord(value.window) ||
    !Array.isArray(value.applyNowJobs) ||
    !Array.isArray(value.goalJobs) ||
    !Array.isArray(value.inactivatedJobs) ||
    !isRecord(value.sourceHealth) ||
    !Array.isArray(value.unhealthySources)
  ) {
    throw new Error("invalid digest outbox payload");
  }
  return value as DailyDigestEmailProps;
}

function historyContext(row: OutboxRecord): { scanRunId: string | null; jobIds: string[] } {
  if (row.type === "immediate") {
    try {
      return immediatePayload(row.payload);
    } catch {
      return { scanRunId: null, jobIds: [] };
    }
  }
  const payload = row.payload;
  const ids = [payload.applyNowJobs, payload.goalJobs, payload.inactivatedJobs]
    .filter(Array.isArray)
    .flatMap((items) => items)
    .flatMap((item) => (isRecord(item) && typeof item.id === "string" ? [item.id] : []));
  return { scanRunId: null, jobIds: [...new Set(ids)] };
}

async function messageForOutbox(
  db: Database,
  row: OutboxRecord,
  config: { from: string; to: string; appUrl: string },
): Promise<EmailMessage> {
  if (row.type === "immediate") {
    const payload = immediatePayload(row.payload);
    const run = await db.query.scanRuns.findFirst({
      where: (table, { eq }) => eq(table.id, payload.scanRunId),
    });
    if (!run) throw new Error(`scan run not found for immediate email: ${payload.scanRunId}`);
    const jobs = await loadEmailJobs(db, payload.jobIds, config.appUrl);
    const rendered = await renderImmediateMatchesEmail({
      generatedAt: (run.finishedAt ?? run.startedAt).toISOString(),
      jobs,
    });
    return {
      from: config.from,
      to: config.to,
      subject: `${jobs.length} new apply-now match${jobs.length === 1 ? "" : "es"}`,
      html: rendered.html,
      text: rendered.text,
      idempotencyKey: row.idempotencyKey,
    };
  }
  const payload = digestPayload(row.payload);
  const rendered = await renderDailyDigestEmail(payload);
  const newJobs = payload.applyNowJobs.length + payload.goalJobs.length;
  return {
    from: config.from,
    to: config.to,
    subject: `Daily job digest: ${newJobs} new job${newJobs === 1 ? "" : "s"}`,
    html: rendered.html,
    text: rendered.text,
    idempotencyKey: row.idempotencyKey,
  };
}

function validatedMaterializedMessage(row: OutboxRecord): EmailMessage {
  const message = parseEmailMessage(row.materializedMessage);
  if (message.idempotencyKey !== row.idempotencyKey) {
    throw new Error("invalid email message snapshot: idempotencyKey does not match outbox");
  }
  return message;
}

async function materializedRowForOutbox(
  db: Database,
  row: OutboxRecord,
  now: Date,
): Promise<OutboxRecord> {
  if (row.materializedMessage !== null) return row;
  if (!row.claimToken) throw new Error(`claimed outbox has no claim token: ${row.id}`);

  const candidate = parseEmailMessage(await messageForOutbox(db, row, deliveryConfig()));
  if (candidate.idempotencyKey !== row.idempotencyKey) {
    throw new Error("invalid email message snapshot: idempotencyKey does not match outbox");
  }
  return materializeOutboxMessage(db, {
    id: row.id,
    claimToken: row.claimToken,
    message: candidate,
    materializedAt: now,
  });
}

function snapshotRecipient(row: OutboxRecord): string {
  if (
    row.materializedMessage !== null &&
    typeof row.materializedMessage === "object" &&
    !Array.isArray(row.materializedMessage) &&
    "to" in row.materializedMessage &&
    typeof row.materializedMessage.to === "string"
  ) {
    return row.materializedMessage.to;
  }
  return "<unresolved-notification-recipient>";
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "Unknown email delivery error";
  return message.slice(0, 2_000);
}

export async function finalizeImmediateBatch(db: Database, scanRunId: string): Promise<void> {
  const [events, run] = await Promise.all([
    db.query.jobEvents.findMany({
      columns: { jobId: true },
      where: (table, { and, eq }) =>
        and(
          eq(table.scanRunId, scanRunId),
          eq(table.eventType, "discovered"),
          eq(table.matchCategory, "apply_now"),
        ),
      orderBy: (table, { asc }) => [asc(table.jobId)],
    }),
    db.query.scanRuns.findFirst({ where: (table, { eq }) => eq(table.id, scanRunId) }),
  ]);
  if (!run) throw new Error(`scan run not found: ${scanRunId}`);
  const details = immediateOutboxDetails(
    scanRunId,
    events.map(({ jobId }) => jobId),
  );
  if (!details) return;
  const queuedAt = run.finishedAt ?? run.startedAt;
  await enqueueOutbox(db, {
    type: "immediate",
    idempotencyKey: details.idempotencyKey,
    payload: details.payload,
    now: queuedAt,
    nextAttemptAt: queuedAt,
  });
}

export async function processNotificationOutbox(
  db: Database,
  sender: EmailSender,
  now: Date,
  clock: () => Date = () => new Date(),
  signal?: AbortSignal,
): Promise<OutboxProcessSummary> {
  const throwIfAborted = (): void => {
    if (!signal?.aborted) return;
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException("Notification processing aborted", "AbortError");
  };
  throwIfAborted();
  const claimed = await claimOutbox(db, now, 10);
  const summary = { claimed: claimed.length, delivered: 0, failed: 0 };

  for (const row of claimed) {
    throwIfAborted();
    if (!row.claimToken) throw new Error(`claimed outbox has no claim token: ${row.id}`);
    const context = historyContext(row);
    let recipient = snapshotRecipient(row);
    let result: { messageId: string };
    try {
      await materializedRowForOutbox(db, row, now);
      const renewed = await renewOutboxClaimForSend(db, {
        id: row.id,
        claimToken: row.claimToken,
        now: clock(),
      });
      const message = validatedMaterializedMessage(renewed);
      recipient = message.to;
      result = signal ? await sender.send(message, { signal }) : await sender.send(message);
    } catch (error) {
      throwIfAborted();
      if (error instanceof OutboxClaimLostError) continue;
      const attempt = row.attempts + 1;
      const retryable = !(error instanceof EmailDeliveryError) || error.retryable;
      const terminal = !retryable || attempt >= 5;
      const delay = RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)]!;
      await recordOutboxFailed(db, {
        outboxId: row.id,
        claimToken: row.claimToken,
        scanRunId: context.scanRunId,
        jobIds: context.jobIds,
        type: row.type,
        recipient,
        failedAt: now,
        nextAttemptAt: new Date(now.getTime() + delay),
        error: errorMessage(error),
        terminal,
      });
      summary.failed += 1;
      continue;
    }
    throwIfAborted();
    await recordOutboxDelivered(db, {
      outboxId: row.id,
      claimToken: row.claimToken,
      scanRunId: context.scanRunId,
      jobIds: context.jobIds,
      type: row.type,
      recipient,
      deliveredAt: now,
      resendMessageId: result.messageId,
    });
    summary.delivered += 1;
  }
  return summary;
}
