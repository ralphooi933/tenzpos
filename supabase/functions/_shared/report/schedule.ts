// When the daily report is due. Pure: the run orchestrator passes in the clock.
import { toMyt } from '../../../../src/domain/time.ts';

const SEND_TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

function previousDay(dateISO: string): string {
  const [y, m, d] = dateISO.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

/**
 * Today and yesterday as Malaysia dates, and whether today's report is due: true once the MYT
 * time of day has reached `sendTime` ('HH:MM'). A malformed `sendTime` throws.
 */
export function planRun(now: Date, sendTime: string): { today: string; yesterday: string; todayDue: boolean } {
  const m = SEND_TIME.exec(sendTime);
  if (!m) throw new RangeError(`Bad send time "${sendTime}", expected HH:MM`);
  const due = Number(m[1]) * 60 + Number(m[2]);
  const myt = toMyt(now);
  return { today: myt.dateISO, yesterday: previousDay(myt.dateISO), todayDue: myt.minutes >= due };
}

/** A day stays claimable as a new report for this many days, today included. */
export const CATCH_UP_DAYS = 7;
/** Yesterday is checked for an updated report only until this MYT time of day (minutes since midnight). */
export const YESTERDAY_UPDATES_UNTIL_MINUTES = 6 * 60;

/**
 * The dates one run looks at, oldest first: every MYT day from CATCH_UP_DAYS - 1 days ago up to today
 * whose send time has come (any earlier day always has; today only once todayDue). `recheck` marks the
 * days that may also get an "Updated report" after delivery: today, and yesterday until 06:00 MYT.
 */
export function catchUpPlan(now: Date, sendTime: string): Array<{ date: string; recheck: boolean }> {
  const { today, yesterday, todayDue } = planRun(now, sendTime);
  const minutes = toMyt(now).minutes;
  const out: Array<{ date: string; recheck: boolean }> = [];
  const [y, m, d] = today.split('-').map(Number) as [number, number, number];
  for (let back = CATCH_UP_DAYS - 1; back >= 0; back--) {
    const date = new Date(Date.UTC(y, m - 1, d - back)).toISOString().slice(0, 10);
    if (back === 0 && !todayDue) continue;
    out.push({ date, recheck: date === today || (date === yesterday && minutes < YESTERDAY_UPDATES_UNTIL_MINUTES) });
  }
  return out;
}
