import { Resend, type ErrorResponse } from "resend";
import type { EmailSender } from "./types";

type EmailDeliveryErrorInput = {
  message: string;
  code: string;
  statusCode: number | null;
  retryable: boolean;
};

export class EmailDeliveryError extends Error {
  readonly code: string;
  readonly statusCode: number | null;
  readonly retryable: boolean;

  constructor(input: EmailDeliveryErrorInput) {
    super(input.message);
    this.name = "EmailDeliveryError";
    this.code = input.code;
    this.statusCode = input.statusCode;
    this.retryable = input.retryable;
  }
}

function fromResendError(error: ErrorResponse): EmailDeliveryError {
  return new EmailDeliveryError({
    message: error.message,
    code: error.name,
    statusCode: error.statusCode,
    retryable: error.name !== "invalid_idempotent_request",
  });
}

export function createResendSender(apiKey: string): EmailSender {
  const resend = new Resend(apiKey);
  return {
    async send(message, context) {
      const requestOptions = {
        idempotencyKey: message.idempotencyKey,
        ...(context?.signal ? { signal: context.signal } : {}),
      };
      const response = await resend.emails.send(
        {
          from: message.from,
          to: message.to,
          subject: message.subject,
          html: message.html,
          text: message.text,
        },
        requestOptions,
      );
      if (response.error) throw fromResendError(response.error);
      if (!response.data?.id) {
        throw new EmailDeliveryError({
          message: "Resend returned success without a message ID",
          code: "missing_message_id",
          statusCode: null,
          retryable: true,
        });
      }
      return { messageId: response.data.id };
    },
  };
}
