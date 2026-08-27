import type { Database } from "@job-monitor/db";

export type DigestDeliveryState = {
  lastDeliveredAt: Date | null;
  greatestValidCutoff: Date | null;
};

type DigestDeliveryRow = {
  lastDeliveredAt: Date | string | null;
  greatestValidCutoff: string | null;
};

function dateValue(value: Date | string | null): Date | null {
  if (value === null) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function canonicalCutoff(value: string | null): Date | null {
  if (value === null) return null;
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value ? parsed : null;
}

export async function loadDigestDeliveryState(
  db: Database,
  now: Date,
): Promise<DigestDeliveryState> {
  const nowIso = now.toISOString();
  const rows = await db.$client<DigestDeliveryRow[]>`
    with delivered as (
      select
        n.sent_at as "sentAt",
        o.payload #>> '{window,to}' as cutoff
      from notifications n
      inner join notification_outbox o on o.id = n.outbox_id
      where n.type = 'digest'
        and n.status = 'delivered'
        and o.type = 'digest'
        and o.status = 'delivered'
    ), validated as (
      select
        "sentAt",
        case
          when cutoff ~ '^[0-9]{4}-(0[1-9]|1[0-2])-([0-2][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\\.[0-9]{3}Z$'
          then case
            when (
              substring(cutoff from 6 for 2) in ('01', '03', '05', '07', '08', '10', '12')
              and substring(cutoff from 9 for 2) between '01' and '31'
            ) or (
              substring(cutoff from 6 for 2) in ('04', '06', '09', '11')
              and substring(cutoff from 9 for 2) between '01' and '30'
            ) or (
              substring(cutoff from 6 for 2) = '02'
              and substring(cutoff from 9 for 2) between '01' and '28'
            ) or (
              substring(cutoff from 6 for 2) = '02'
              and substring(cutoff from 9 for 2) = '29'
              and (
                substring(cutoff from 1 for 4)::int % 400 = 0
                or (
                  substring(cutoff from 1 for 4)::int % 4 = 0
                  and substring(cutoff from 1 for 4)::int % 100 <> 0
                )
              )
            ) then cutoff
          end
        end as "validCutoff"
      from delivered
    )
    select
      max("sentAt") as "lastDeliveredAt",
      max("validCutoff") filter (where "validCutoff" <= ${nowIso}) as "greatestValidCutoff"
    from validated
  `;
  const row = rows[0];
  return {
    lastDeliveredAt: dateValue(row?.lastDeliveredAt ?? null),
    greatestValidCutoff: canonicalCutoff(row?.greatestValidCutoff ?? null),
  };
}
