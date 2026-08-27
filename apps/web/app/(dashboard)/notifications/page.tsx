import { formatDenverTimestamp } from "../../../src/dashboard-format";
import { requireAdmin } from "../../../src/auth";
import {
  DashboardValidationError,
  parseHistorySearchParams,
  type NotificationView,
} from "../../../src/server/queries/dashboard";
import { readNotifications } from "../../../src/server/queries/dashboard-runtime";

type SearchParams = Record<string, string | string[] | undefined>;

function titleCase(value: string): string {
  return value.replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function statusLabel(status: NotificationView["status"]): string {
  return status === "failed" ? "Terminal failed" : titleCase(status);
}

function NotificationTable({
  notifications,
  nextCursor,
}: {
  notifications: NotificationView[];
  nextCursor: string | null;
}) {
  if (notifications.length === 0) {
    return (
      <section className="empty-state" aria-labelledby="empty-notifications-heading">
        <h2 id="empty-notifications-heading">No notifications recorded yet.</h2>
        <p>Pending outbox work and delivery history will appear here.</p>
      </section>
    );
  }
  return (
    <>
      <div className="table-scroll" tabIndex={0} aria-label="Scrollable notification history table">
        <table className="operations-table notification-table">
          <caption>Notification outbox and delivery history</caption>
          <thead>
            <tr>
              <th scope="col">Created</th>
              <th scope="col">Type</th>
              <th scope="col">Delivery state</th>
              <th scope="col">Attempts</th>
              <th scope="col">Recipient and provider</th>
              <th scope="col">Related records</th>
              <th scope="col">Error</th>
            </tr>
          </thead>
          <tbody>
            {notifications.map((notification) => (
              <tr key={notification.id}>
                <th scope="row">{formatDenverTimestamp(notification.createdAt)}</th>
                <td>{titleCase(notification.type)}</td>
                <td>
                  <span className={`delivery-state delivery-${notification.status}`}>
                    {statusLabel(notification.status)}
                  </span>
                  {notification.status === "delivered" ? (
                    <small>Sent {formatDenverTimestamp(notification.sentAt, "Not recorded")}</small>
                  ) : null}
                  {notification.status === "pending" && notification.nextAttemptAt ? (
                    <small>Next attempt {formatDenverTimestamp(notification.nextAttemptAt)}</small>
                  ) : null}
                  {notification.status === "sending" ? <small>Delivery in progress</small> : null}
                </td>
                <td>{notification.attempts}</td>
                <td>
                  {notification.recipient ?? "Not materialized"}
                  <small>{notification.resendMessageId ?? "No Resend ID"}</small>
                </td>
                <td>
                  {notification.scanRunId ? (
                    <a className="text-link" href={`/scans/${notification.scanRunId}`}>
                      Scan run
                    </a>
                  ) : (
                    <span>No scan run</span>
                  )}
                  {notification.jobIds.length > 0 ? (
                    <ul className="compact-link-list">
                      {notification.jobIds.map((jobId, index) => (
                        <li key={jobId}>
                          <a href={`/jobs/${jobId}`}>Job {index + 1}</a>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <small>No related job IDs</small>
                  )}
                </td>
                <td>{notification.error ?? "No error recorded"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {nextCursor ? (
        <nav className="pagination" aria-label="Notification history pagination">
          <a
            className="button button-secondary"
            href={`/notifications?cursor=${encodeURIComponent(nextCursor)}`}
          >
            Next page
          </a>
        </nav>
      ) : null}
    </>
  );
}

export default async function NotificationsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  await requireAdmin();
  let cursor: string | undefined;
  try {
    cursor = parseHistorySearchParams("notifications", await searchParams);
  } catch (error) {
    if (!(error instanceof DashboardValidationError)) throw error;
    return (
      <div className="page-stack">
        <header className="page-header">
          <div>
            <p className="eyebrow">Delivery operations</p>
            <h1>Notifications</h1>
            <p>Inspect durable outbox state and provider delivery history.</p>
          </div>
        </header>
        <p className="form-error-summary" role="alert">
          The requested history page is invalid.
        </p>
        <NotificationTable notifications={[]} nextCursor={null} />
      </div>
    );
  }

  const notifications = await readNotifications(cursor);
  return (
    <div className="page-stack">
      <header className="page-header">
        <div>
          <p className="eyebrow">Delivery operations</p>
          <h1>Notifications</h1>
          <p>Inspect pending work, retries, terminal failures, and delivered Resend records.</p>
        </div>
      </header>
      <NotificationTable
        notifications={notifications.items}
        nextCursor={notifications.nextCursor}
      />
    </div>
  );
}
