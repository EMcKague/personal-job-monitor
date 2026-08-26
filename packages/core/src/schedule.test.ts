import { describe, expect, it } from "vitest";
import { isDenverSlot, scheduleKey } from "./schedule";

describe("Denver scheduling", () => {
  it("recognizes 6 AM in summer and winter", () => {
    expect(isDenverSlot(new Date("2026-07-01T12:30:00Z"), 6)).toBe(true);
    expect(isDenverSlot(new Date("2026-01-01T13:30:00Z"), 6)).toBe(true);
  });

  it("uses the Denver local hour across the daylight-saving transition", () => {
    expect(isDenverSlot(new Date("2026-03-08T12:30:00Z"), 6)).toBe(true);
    expect(isDenverSlot(new Date("2026-03-08T13:30:00Z"), 6)).toBe(false);
  });

  it("creates one local-date idempotency key", () => {
    expect(scheduleKey("morning-scan", new Date("2026-07-01T12:30:00Z"))).toBe(
      "morning-scan:2026-07-01",
    );
  });

  it("uses the Denver date rather than the UTC date", () => {
    expect(scheduleKey("daily-digest", new Date("2026-07-01T01:30:00Z"))).toBe(
      "daily-digest:2026-06-30",
    );
  });
});
