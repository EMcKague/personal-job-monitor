import { describe, expect, it } from "vitest";
import { parseEmailMessage } from "./types";

const message = {
  from: "Job Watch <jobs@example.com>",
  to: "owner@example.com",
  subject: "New matches",
  html: "<p>New matches</p>",
  text: "New matches",
  idempotencyKey: "immediate:scan:digest",
};

describe("parseEmailMessage", () => {
  it("returns a complete durable email message without retaining extra fields", () => {
    expect(parseEmailMessage({ ...message, ignored: "field" })).toEqual(message);
  });

  it.each([
    null,
    {},
    { ...message, from: 42 },
    { ...message, to: "" },
    { ...message, idempotencyKey: undefined },
  ])("rejects malformed materialized messages", (value) => {
    expect(() => parseEmailMessage(value)).toThrow(/email message/i);
  });
});
