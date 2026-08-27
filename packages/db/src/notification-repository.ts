import { createHash } from "node:crypto";
import { and, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { Database } from "./client";
import type { JobTransaction } from "./job-repository";
import {
  notificationOutbox,
  notifications,
  type NotificationType,
  type OutboxRecord,
} from "./schema";

export type EnqueueOutboxInput = {
  type: NotificationType;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  now?: Date;
  nextAttemptAt?: Date;
};

export type DeliveredOutboxInput = {
  id: string;
  claimToken: string;
  deliveredAt: Date;
};

export type FailedOutboxInput = {
  id: string;
  claimToken: string;
  failedAt: Date;
  nextAttemptAt: Date;
  error: string;
  terminal: boolean;
};

export type MaterializeOutboxMessageInput = {
  id: string;
  claimToken: string;
  message: unknown;
  materializedAt: Date;
};

export type RenewOutboxClaimForSendInput = {
  id: string;
  claimToken: string;
  now: Date;
};

export class OutboxClaimLostError extends Error {
  constructor(id: string) {
    super(`outbox claim is not active: ${id}`);
    this.name = "OutboxClaimLostError";
  }
}

export type ImmediateOutboxDetails = {
  idempotencyKey: string;
  payload: { scanRunId: string; jobIds: string[] };
};

type NotificationHistoryInput = {
  outboxId: string;
  claimToken: string;
  scanRunId: string | null;
  jobIds: string[];
  type: NotificationType;
  recipient: string;
};

export type RecordDeliveredOutboxInput = NotificationHistoryInput & {
  deliveredAt: Date;
  resendMessageId: string;
};

export type RecordFailedOutboxInput = NotificationHistoryInput & {
  failedAt: Date;
  nextAttemptAt: Date;
  error: string;
  terminal: boolean;
};

export function immediateOutboxDetails(
  scanRunId: string,
  jobIds: readonly string[],
): ImmediateOutboxDetails | null {
  const sortedJobIds = [...new Set(jobIds)].sort();
  if (sortedJobIds.length === 0) return null;
  const digest = createHash("sha256").update(sortedJobIds.join(",")).digest("hex");
  return {
    idempotencyKey: `immediate:${scanRunId}:${digest}`,
    payload: { scanRunId, jobIds: sortedJobIds },
  };
}

export async function enqueueOutbox(
  db: Database,
  input: EnqueueOutboxInput,
): Promise<{ created: boolean; id: string }> {
  const now = input.now ?? new Date();
  const [created] = await db
    .insert(notificationOutbox)
    .values({
      type: input.type,
      idempotencyKey: input.idempotencyKey,
      payload: input.payload,
      nextAttemptAt: input.nextAttemptAt ?? now,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: notificationOutbox.idempotencyKey })
    .returning({ id: notificationOutbox.id });
  if (created) return { created: true, id: created.id };

  const [existing] = await db
    .select({ id: notificationOutbox.id })
    .from(notificationOutbox)
    .where(eq(notificationOutbox.idempotencyKey, input.idempotencyKey))
    .limit(1);
  if (!existing) throw new Error(`outbox conflict could not be reloaded: ${input.idempotencyKey}`);
  return { created: false, id: existing.id };
}

export async function claimOutbox(db: Database, now: Date, limit: number): Promise<OutboxRecord[]> {
  if (limit <= 0) return [];
  return db.transaction(async (tx) => {
    const selected = await tx
      .select({ id: notificationOutbox.id })
      .from(notificationOutbox)
      .where(
        or(
          and(
            eq(notificationOutbox.status, "pending"),
            lte(notificationOutbox.nextAttemptAt, now),
            or(isNull(notificationOutbox.lockedUntil), lte(notificationOutbox.lockedUntil, now)),
          ),
          and(eq(notificationOutbox.status, "sending"), lte(notificationOutbox.lockedUntil, now)),
        ),
      )
      .orderBy(notificationOutbox.nextAttemptAt, notificationOutbox.createdAt)
      .limit(limit)
      .for("update", { skipLocked: true });
    if (selected.length === 0) return [];
    return tx
      .update(notificationOutbox)
      .set({
        status: "sending",
        lockedUntil: new Date(now.getTime() + 300_000),
        claimToken: sql`gen_random_uuid()`,
        updatedAt: now,
      })
      .where(
        inArray(
          notificationOutbox.id,
          selected.map(({ id }) => id),
        ),
      )
      .returning();
  });
}

export async function materializeOutboxMessage(
  db: Database,
  input: MaterializeOutboxMessageInput,
): Promise<OutboxRecord> {
  return db.transaction(async (tx) => {
    const [materialized] = await tx
      .update(notificationOutbox)
      .set({ materializedMessage: input.message, updatedAt: input.materializedAt })
      .where(
        and(
          eq(notificationOutbox.id, input.id),
          eq(notificationOutbox.status, "sending"),
          eq(notificationOutbox.claimToken, input.claimToken),
          isNull(notificationOutbox.materializedMessage),
        ),
      )
      .returning();
    if (materialized) return materialized;

    const [existing] = await tx
      .select()
      .from(notificationOutbox)
      .where(
        and(
          eq(notificationOutbox.id, input.id),
          eq(notificationOutbox.status, "sending"),
          eq(notificationOutbox.claimToken, input.claimToken),
        ),
      )
      .limit(1);
    if (!existing) throw new OutboxClaimLostError(input.id);
    if (existing.materializedMessage === null) {
      throw new Error(`outbox message could not be materialized: ${input.id}`);
    }
    return existing;
  });
}

export async function renewOutboxClaimForSend(
  db: Database,
  input: RenewOutboxClaimForSendInput,
): Promise<OutboxRecord> {
  const [renewed] = await db
    .update(notificationOutbox)
    .set({
      lockedUntil: new Date(input.now.getTime() + 300_000),
      updatedAt: input.now,
    })
    .where(
      and(
        eq(notificationOutbox.id, input.id),
        eq(notificationOutbox.status, "sending"),
        eq(notificationOutbox.claimToken, input.claimToken),
        gt(notificationOutbox.lockedUntil, input.now),
      ),
    )
    .returning();
  if (!renewed) throw new OutboxClaimLostError(input.id);
  return renewed;
}

export async function markOutboxDelivered(
  db: Database,
  input: DeliveredOutboxInput,
): Promise<void> {
  await db.transaction((tx) => markOutboxDeliveredInTransaction(tx, input));
}

async function markOutboxDeliveredInTransaction(
  tx: JobTransaction,
  input: DeliveredOutboxInput,
): Promise<void> {
  const [updated] = await tx
    .update(notificationOutbox)
    .set({
      status: "delivered",
      lockedUntil: null,
      claimToken: null,
      lastError: null,
      updatedAt: input.deliveredAt,
    })
    .where(
      and(
        eq(notificationOutbox.id, input.id),
        eq(notificationOutbox.status, "sending"),
        eq(notificationOutbox.claimToken, input.claimToken),
      ),
    )
    .returning({ id: notificationOutbox.id });
  if (!updated) throw new Error(`outbox claim is not active: ${input.id}`);
}

export async function markOutboxFailed(db: Database, input: FailedOutboxInput): Promise<void> {
  await db.transaction((tx) => markOutboxFailedInTransaction(tx, input));
}

async function markOutboxFailedInTransaction(
  tx: JobTransaction,
  input: FailedOutboxInput,
): Promise<void> {
  const [updated] = await tx
    .update(notificationOutbox)
    .set({
      status: input.terminal ? "failed" : "pending",
      attempts: sql`${notificationOutbox.attempts} + 1`,
      nextAttemptAt: input.nextAttemptAt,
      lockedUntil: null,
      claimToken: null,
      lastError: input.error,
      updatedAt: input.failedAt,
    })
    .where(
      and(
        eq(notificationOutbox.id, input.id),
        eq(notificationOutbox.status, "sending"),
        eq(notificationOutbox.claimToken, input.claimToken),
      ),
    )
    .returning({ id: notificationOutbox.id });
  if (!updated) throw new Error(`outbox claim is not active: ${input.id}`);
}

export async function recordOutboxDelivered(
  db: Database,
  input: RecordDeliveredOutboxInput,
): Promise<void> {
  await db.transaction(async (tx) => {
    await markOutboxDeliveredInTransaction(tx, {
      id: input.outboxId,
      claimToken: input.claimToken,
      deliveredAt: input.deliveredAt,
    });

    await tx
      .insert(notifications)
      .values({
        outboxId: input.outboxId,
        scanRunId: input.scanRunId,
        jobIds: input.jobIds,
        type: input.type,
        recipient: input.recipient,
        status: "delivered",
        resendMessageId: input.resendMessageId,
        errorMessage: null,
        sentAt: input.deliveredAt,
        createdAt: input.deliveredAt,
      })
      .onConflictDoUpdate({
        target: notifications.outboxId,
        set: {
          scanRunId: input.scanRunId,
          jobIds: input.jobIds,
          type: input.type,
          recipient: input.recipient,
          status: "delivered",
          resendMessageId: input.resendMessageId,
          errorMessage: null,
          sentAt: input.deliveredAt,
        },
      });
  });
}

export async function recordOutboxFailed(
  db: Database,
  input: RecordFailedOutboxInput,
): Promise<void> {
  await db.transaction(async (tx) => {
    await markOutboxFailedInTransaction(tx, {
      id: input.outboxId,
      claimToken: input.claimToken,
      failedAt: input.failedAt,
      nextAttemptAt: input.nextAttemptAt,
      error: input.error,
      terminal: input.terminal,
    });

    await tx
      .insert(notifications)
      .values({
        outboxId: input.outboxId,
        scanRunId: input.scanRunId,
        jobIds: input.jobIds,
        type: input.type,
        recipient: input.recipient,
        status: "failed",
        resendMessageId: null,
        errorMessage: input.error,
        sentAt: null,
        createdAt: input.failedAt,
      })
      .onConflictDoUpdate({
        target: notifications.outboxId,
        set: {
          scanRunId: input.scanRunId,
          jobIds: input.jobIds,
          type: input.type,
          recipient: input.recipient,
          status: "failed",
          resendMessageId: null,
          errorMessage: input.error,
          sentAt: null,
        },
      });
  });
}
