export interface DashboardSignOutDependencies {
  authorize(): Promise<unknown>;
  signOut(): Promise<unknown>;
}

export async function signOutFromDashboardWithDependencies(
  dependencies: DashboardSignOutDependencies,
): Promise<void> {
  await dependencies.authorize();
  await dependencies.signOut();
}
