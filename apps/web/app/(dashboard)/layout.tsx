import type { ReactNode } from "react";
import { AppNav } from "../../components/app-nav";
import { requireAdmin, signOut } from "../../src/auth";

async function signOutFromDashboard() {
  "use server";
  await signOut({ redirectTo: "/signin" });
}

export default async function DashboardLayout({ children }: Readonly<{ children: ReactNode }>) {
  const session = await requireAdmin();

  return (
    <div className="dashboard-shell">
      <a className="skip-link" href="#dashboard-content">
        Skip to dashboard content
      </a>
      <AppNav
        adminEmail={session.user?.email ?? "Configured administrator"}
        signOutAction={signOutFromDashboard}
      />
      <main className="dashboard-content" id="dashboard-content" tabIndex={-1}>
        {children}
      </main>
    </div>
  );
}
