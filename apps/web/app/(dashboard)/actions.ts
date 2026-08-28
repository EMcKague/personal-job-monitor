"use server";

import { requireAdmin, signOut } from "../../src/auth";
import { signOutFromDashboardWithDependencies } from "../../src/server/dashboard-actions";

export async function signOutFromDashboard(): Promise<void> {
  await signOutFromDashboardWithDependencies({
    authorize: requireAdmin,
    signOut: async () => signOut({ redirectTo: "/signin" }),
  });
}
