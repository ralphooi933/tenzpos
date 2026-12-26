const DAY_MS = 24 * 3600_000;

/** Parses `YYYY-MM-DD` to a UTC-midnight timestamp; throws on anything malformed or impossible. */
function dateMs(dateISO: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateISO);
  const ms = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== dateISO) {
    throw new RangeError(`Invalid date ${dateISO}`);
  }
  return ms;
}

/** Weekday 0 = Sunday … 6 = Saturday, from the date string alone (no local time zone). */
function weekdayOf(dateISO: string): number {
  return new Date(dateMs(dateISO)).getUTCDay();
}

export function isClosedDay(dateISO: string, closedWeekdays: number[], holidays: string[]): boolean {
  return closedWeekdays.includes(weekdayOf(dateISO)) || holidays.includes(dateISO);
}

/** The first date after `todayISO` that is not closed, or null if the next 366 days are all closed. */
export function nextWorkingDay(todayISO: string, closedWeekdays: number[], holidays: string[]): string | null {
  const start = dateMs(todayISO);
  for (let i = 1; i <= 366; i++) {
    const d = new Date(start + i * DAY_MS).toISOString().slice(0, 10);
    if (!isClosedDay(d, closedWeekdays, holidays)) return d;
  }
  return null;
}
