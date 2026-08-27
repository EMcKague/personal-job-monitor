import { describe, expect, it, vi } from "vitest";
import { signOutFromDashboardWithDependencies } from "./dashboard-actions";

describe("dashboard actions", () => {
  it("authorizes before sign-out and never calls sign-out for an unauthorized request", async () => {
    const unauthorized = new Error("Unauthorized");
    const events: string[] = [];
    const authorize = vi.fn(async () => {
      events.push("authorize");
      throw unauthorized;
    });
    const signOut = vi.fn(async () => {
      events.push("sign-out");
    });

    await expect(signOutFromDashboardWithDependencies({ authorize, signOut })).rejects.toBe(
      unauthorized,
    );

    expect(events).toEqual(["authorize"]);
    expect(signOut).not.toHaveBeenCalled();
  });

  it("signs out only after authorization succeeds", async () => {
    const events: string[] = [];

    await signOutFromDashboardWithDependencies({
      authorize: async () => {
        events.push("authorize");
      },
      signOut: async () => {
        events.push("sign-out");
      },
    });

    expect(events).toEqual(["authorize", "sign-out"]);
  });
});
