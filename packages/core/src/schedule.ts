export type ScheduleTask = "morning-scan" | "evening-scan" | "daily-digest";

const denverFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Denver",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  hourCycle: "h23",
});

type DenverDateTime = {
  date: string;
  hour: number;
};

function denverDateTime(now: Date): DenverDateTime {
  const parts = new Map(
    denverFormatter
      .formatToParts(now)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );
  const year = parts.get("year");
  const month = parts.get("month");
  const day = parts.get("day");
  const hour = parts.get("hour");

  if (year === undefined || month === undefined || day === undefined || hour === undefined) {
    throw new Error("Denver date formatting failed");
  }

  return { date: `${year}-${month}-${day}`, hour: Number(hour) };
}

export function isDenverSlot(now: Date, hour: 6 | 17 | 18): boolean {
  return denverDateTime(now).hour === hour;
}

export function scheduleKey(task: ScheduleTask, now: Date): string {
  return `${task}:${denverDateTime(now).date}`;
}
