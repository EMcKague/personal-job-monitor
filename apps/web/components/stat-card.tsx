export function StatCard({
  label,
  value,
  detail,
}: {
  label: string;
  value: string | number;
  detail: string;
}) {
  return (
    <article className="stat-card">
      <p>{label}</p>
      <strong aria-label={`${label}: ${value}`}>{value}</strong>
      <small>{detail}</small>
    </article>
  );
}
