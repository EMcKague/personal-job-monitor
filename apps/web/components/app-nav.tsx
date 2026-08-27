const links = [
  { href: "/", label: "Overview" },
  { href: "/sources", label: "Sources" },
  { href: "/jobs", label: "Jobs" },
  { href: "/scans", label: "Scan history" },
  { href: "/notifications", label: "Notifications" },
] as const;

export function AppNav({
  adminEmail,
  signOutAction,
}: {
  adminEmail: string;
  signOutAction?: () => Promise<void>;
}) {
  return (
    <header className="app-header">
      <div className="app-brand">
        <a href="/" aria-label="Personal Job Monitor overview">
          <span className="brand-mark" aria-hidden="true">
            JM
          </span>
          <span>
            <strong>Job Monitor</strong>
            <small>Private operations</small>
          </span>
        </a>
      </div>
      <nav className="app-navigation" aria-label="Dashboard">
        {links.map((link) => (
          <a key={link.href} href={link.href}>
            {link.label}
          </a>
        ))}
      </nav>
      <div className="account-menu">
        <span title={adminEmail}>{adminEmail}</span>
        {signOutAction ? (
          <form action={signOutAction}>
            <button className="button-link" type="submit">
              Sign out
            </button>
          </form>
        ) : null}
      </div>
    </header>
  );
}
