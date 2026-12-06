// Time zone helpers. Meals are stored in UTC; "today" is in the user's zone.

/** Minutes the zone is ahead of UTC at the given instant. */
export function tzOffsetMinutes(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return Math.round((asUtc - Math.floor(at.getTime() / 1000) * 1000) / 60000);
}

/** YYYY-MM-DD for the instant in the zone. */
export function localDate(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

/** Human readable local time, e.g. "Sat Dec 5, 12:30 PM". */
export function localDateTime(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  }).format(at);
}

/** UTC ISO range [start, end) covering local dates from..to inclusive. */
export function localDayRange(from: string, to: string, timeZone: string): { start: string; end: string } {
  return { start: localMidnightUtc(from, timeZone).toISOString(), end: localMidnightUtc(addDays(to, 1), timeZone).toISOString() };
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function localMidnightUtc(date: string, timeZone: string): Date {
  const guess = new Date(`${date}T00:00:00Z`);
  // Two passes handle DST transitions near midnight.
  let t = guess.getTime() - tzOffsetMinutes(guess, timeZone) * 60000;
  t = guess.getTime() - tzOffsetMinutes(new Date(t), timeZone) * 60000;
  return new Date(t);
}

/** Parse "YYYY-MM-DDTHH:MM" as local time in the zone (or pass through full ISO with offset). */
export function parseLocalDateTime(value: string, timeZone: string): Date | null {
  if (/[zZ]|[+-]\d\d:\d\d$/.test(value)) {
    const d = new Date(value);
    return isNaN(d.getTime()) ? null : d;
  }
  const m = value.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/);
  if (!m) return null;
  const base = localMidnightUtc(m[1], timeZone);
  return new Date(base.getTime() + (Number(m[2]) * 60 + Number(m[3])) * 60000);
}
