import { timingSafeEqual } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  UnauthorizedRequestError,
  canGoogleProfileSignIn,
  requireBearer,
  type TimingSafeCompare,
} from "./authorization";

const ADMIN_SECRET = "admin-secret-that-is-long-enough-for-tests";

describe("requireBearer", () => {
  it.each([
    ["missing", undefined],
    ["wrong scheme", "Basic credentials"],
    ["missing token", "Bearer"],
    ["extra token", "Bearer first second"],
    ["wrong short token", "Bearer no"],
    ["wrong long token", `Bearer ${"x".repeat(512)}`],
  ])("returns the same safe 401 for a %s authorization value", (_label, authorization) => {
    const request = new Request("https://app.example.com/api/private", {
      headers: authorization === undefined ? {} : { authorization },
    });

    let caught: unknown;
    try {
      requireBearer(request, ADMIN_SECRET);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(UnauthorizedRequestError);
    expect(caught).toMatchObject({ status: 401, code: "unauthorized", message: "Unauthorized" });
    expect(String(caught)).not.toContain(ADMIN_SECRET);
    expect(String(caught)).not.toContain(authorization ?? "<missing>");
  });

  it("accepts exactly the configured bearer token", () => {
    const request = new Request("https://app.example.com/api/private", {
      headers: { authorization: `Bearer ${ADMIN_SECRET}` },
    });

    expect(() => requireBearer(request, ADMIN_SECRET)).not.toThrow();
  });

  it.each([
    ["missing", undefined],
    ["malformed", "Basic credentials"],
    ["wrong length", "Bearer no"],
    ["correct", `Bearer ${ADMIN_SECRET}`],
  ])("performs one fixed-width constant-time comparison for %s credentials", (_label, value) => {
    const compared: Array<[number, number]> = [];
    const compare = vi.fn<TimingSafeCompare>((left, right) => {
      compared.push([left.byteLength, right.byteLength]);
      return timingSafeEqual(left, right);
    });
    const request = new Request("https://app.example.com/api/private", {
      headers: value === undefined ? {} : { authorization: value },
    });

    try {
      requireBearer(request, ADMIN_SECRET, compare);
    } catch (error) {
      expect(error).toBeInstanceOf(UnauthorizedRequestError);
    }

    expect(compare).toHaveBeenCalledTimes(1);
    expect(compared).toEqual([[32, 32]]);
  });
});

describe("canGoogleProfileSignIn", () => {
  it("denies an unverified Google email", () => {
    expect(
      canGoogleProfileSignIn(
        { email: "owner@example.com", email_verified: false },
        "owner@example.com",
      ),
    ).toBe(false);
  });

  it("denies a verified email that is not the exact admin identity", () => {
    expect(
      canGoogleProfileSignIn(
        { email: "owner@example.com.attacker.test", email_verified: true },
        "owner@example.com",
      ),
    ).toBe(false);
  });

  it("accepts a verified case-insensitive exact admin identity", () => {
    expect(
      canGoogleProfileSignIn(
        { email: "OWNER@example.com", email_verified: true },
        "owner@example.com",
      ),
    ).toBe(true);
  });

  it.each([
    [null, "owner@example.com"],
    [{ email_verified: true }, "owner@example.com"],
    [{ email: "owner@example.com", email_verified: "true" }, "owner@example.com"],
    [{ email: "owner@example.com", email_verified: true }, ""],
  ])("fails closed for malformed profile or admin input %#", (profile, adminEmail) => {
    expect(canGoogleProfileSignIn(profile, adminEmail)).toBe(false);
  });
});
