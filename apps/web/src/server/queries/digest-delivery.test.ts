import { notificationOutbox, notifications } from "@job-monitor/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applyMigrations, testDb, truncateAll } from "../../../../../scripts/test-database";
import { loadDigestDeliveryState } from "./digest-delivery";

const NOW = new Date("2026-08-27T18:00:00.000Z");

beforeAll(applyMigrations);
beforeEach(truncateAll);
afterAll(() => testDb.close());

async function delivered(input: { key: string; cutoff: unknown; sentAt: Date }) {
  const [outbox] = await testDb
    .insert(notificationOutbox)
    .values({
      type: "digest",
      idempotencyKey: input.key,
      payload: { window: { to: input.cutoff } },
      status: "delivered",
      nextAttemptAt: input.sentAt,
      createdAt: input.sentAt,
      updatedAt: input.sentAt,
    })
    .returning({ id: notificationOutbox.id });
  if (!outbox) throw new Error("digest fixture missing");
  await testDb.insert(notifications).values({
    outboxId: outbox.id,
    type: "digest",
    recipient: "owner@example.com",
    status: "delivered",
    resendMessageId: `resend-${input.key}`,
    sentAt: input.sentAt,
    createdAt: input.sentAt,
  });
}

describe("delivered digest state", () => {
  it("keeps a delayed delivery timestamp separate from its payload cutoff", async () => {
    const cutoff = new Date("2026-08-27T12:00:00.000Z");
    const deliveredAt = new Date("2026-08-27T14:00:00.000Z");
    await delivered({ key: "digest:delayed", cutoff: cutoff.toISOString(), sentAt: deliveredAt });

    await expect(loadDigestDeliveryState(testDb, NOW)).resolves.toEqual({
      lastDeliveredAt: deliveredAt,
      greatestValidCutoff: cutoff,
    });
  });

  it("does not rewind for an older cutoff delivered after a newer cutoff", async () => {
    const greatest = new Date("2026-08-27T16:00:00.000Z");
    await delivered({
      key: "digest:newer-cutoff",
      cutoff: greatest.toISOString(),
      sentAt: new Date("2026-08-27T16:30:00.000Z"),
    });
    const latestDelivery = new Date("2026-08-27T17:00:00.000Z");
    await delivered({
      key: "digest:older-retry",
      cutoff: "2026-08-27T15:00:00.000Z",
      sentAt: latestDelivery,
    });

    await expect(loadDigestDeliveryState(testDb, NOW)).resolves.toEqual({
      lastDeliveredAt: latestDelivery,
      greatestValidCutoff: greatest,
    });
  });

  it("ignores a malformed newest payload without losing an older valid cutoff", async () => {
    const greatest = new Date("2026-08-27T16:00:00.000Z");
    await delivered({
      key: "digest:valid-before-malformed",
      cutoff: greatest.toISOString(),
      sentAt: new Date("2026-08-27T16:30:00.000Z"),
    });
    const latestDelivery = new Date("2026-08-27T17:10:00.000Z");
    await delivered({
      key: "digest:malformed-newest",
      cutoff: "not-an-iso-timestamp",
      sentAt: latestDelivery,
    });

    await expect(loadDigestDeliveryState(testDb, NOW)).resolves.toEqual({
      lastDeliveredAt: latestDelivery,
      greatestValidCutoff: greatest,
    });
  });

  it("excludes a future cutoff while retaining its independent delivery timestamp", async () => {
    const valid = new Date("2026-08-27T16:00:00.000Z");
    await delivered({
      key: "digest:valid-before-future",
      cutoff: valid.toISOString(),
      sentAt: new Date("2026-08-27T16:30:00.000Z"),
    });
    const latestDelivery = new Date("2026-08-27T17:20:00.000Z");
    await delivered({
      key: "digest:future",
      cutoff: "2026-08-27T18:00:00.001Z",
      sentAt: latestDelivery,
    });

    await expect(loadDigestDeliveryState(testDb, NOW)).resolves.toEqual({
      lastDeliveredAt: latestDelivery,
      greatestValidCutoff: valid,
    });
  });
});
