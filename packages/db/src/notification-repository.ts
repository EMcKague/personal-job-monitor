import { and, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { Database } from "./client";
import { notificationOutbox, type NotificationType, type OutboxRecord } from "./schema";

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

export async function markOutboxDelivered(
  db: Database,
  input: DeliveredOutboxInput,
): Promise<void> {
  const [updated] = await db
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
  const [updated] = await db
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
