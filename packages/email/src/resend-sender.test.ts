import { beforeEach, describe, expect, it, vi } from "vitest";

const send = vi.hoisted(() => vi.fn());

vi.mock("resend", () => ({
  Resend: class {
    emails = { send };
  },
}));

import { EmailDeliveryError, createResendSender } from "./resend-sender";

const message = {
  from: "Job Watch <jobs@example.com>",
  to: "owner@example.com",
  subject: "2 new job matches",
  html: "<p>Two jobs</p>",
  text: "Two jobs",
  idempotencyKey: "immediate:scan-1:digest-1",
};

beforeEach(() => send.mockReset());

describe("createResendSender", () => {
  it("passes the stable email payload and idempotency key through the SDK boundary", async () => {
    send.mockResolvedValue({ data: { id: "email_123" }, error: null, headers: {} });
    const sender = createResendSender("re_test");

    await expect(sender.send(message)).resolves.toEqual({ messageId: "email_123" });
    expect(send).toHaveBeenCalledWith(
      {
        from: message.from,
        to: message.to,
        subject: message.subject,
        html: message.html,
        text: message.text,
      },
      { idempotencyKey: message.idempotencyKey },
    );
  });

  it("propagates the caller deadline signal through the SDK request boundary", async () => {
    send.mockResolvedValue({ data: { id: "email_123" }, error: null, headers: {} });
    const sender = createResendSender("re_test");
    const controller = new AbortController();

    await sender.send(message, { signal: controller.signal });

    expect(send.mock.calls[0]?.[1]).toEqual({
      idempotencyKey: message.idempotencyKey,
      signal: controller.signal,
    });
  });

  it("keeps concurrent idempotency conflicts retryable with an identical retry", async () => {
    send
      .mockResolvedValueOnce({
        data: null,
        error: {
          statusCode: 409,
          name: "concurrent_idempotent_requests",
          message: "original request is still in progress",
        },
        headers: {},
      })
      .mockResolvedValueOnce({ data: { id: "email_123" }, error: null, headers: {} });
    const sender = createResendSender("re_test");

    await expect(sender.send(message)).rejects.toMatchObject({ retryable: true });
    await expect(sender.send(message)).resolves.toEqual({ messageId: "email_123" });
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  });

  it("marks a mismatched-payload idempotency conflict as terminal", async () => {
    send.mockResolvedValue({
      data: null,
      error: {
        statusCode: 409,
        name: "invalid_idempotent_request",
        message: "same key used with a different payload",
      },
      headers: {},
    });

    await expect(createResendSender("re_test").send(message)).rejects.toBeInstanceOf(
      EmailDeliveryError,
    );
    await expect(createResendSender("re_test").send(message)).rejects.toMatchObject({
      retryable: false,
      code: "invalid_idempotent_request",
      statusCode: 409,
    });
  });

  it("rejects a malformed success without a message ID", async () => {
    send.mockResolvedValue({ data: null, error: null, headers: {} });

    await expect(createResendSender("re_test").send(message)).rejects.toMatchObject({
      retryable: true,
      code: "missing_message_id",
    });
  });
});
