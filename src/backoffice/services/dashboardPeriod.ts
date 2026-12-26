import { formatDateDMY } from '../../domain/time';

/** The date range, comparison and time-of-day window the dashboard follows. Dates are MYT `YYYY-MM-DD`. */
export type PresetId = 'today' | 'yesterday' | 'thisWeek' | 'lastWeek' | 'last7' | 'thisMonth' | 'lastMonth' | 'last30' | 'custom';

export const PRESETS: Array<{ id: PresetId; label: string }> = [
  { id: 'today', label: 'Today' },
  { id: 'yesterday', label: 'Yesterday' },
  { id: 'thisWeek', label: 'This week' },
  { id: 'lastWeek', label: 'Last week' },
  { id: 'last7', label: 'Last 7 days' },
  { id: 'thisMonth', label: 'This month' },
  { id: 'lastMonth', label: 'Last month' },
  { id: 'last30', label: 'Last 30 days' },
  { id: 'custom', label: 'Custom range' },
];

export interface DateRange {
  from: string;
  to: string;
}

export interface TimeWindow {
  /** `HH:MM`, on a quarter hour. */
  from: string;
  /** `HH:MM`, the last minute counted: `HH:14`, `HH:29`, `HH:44` or `HH:59`. */
  to: string;
}

export const FULL_DAY: TimeWindow = { from: '00:00', to: '23:59' };
/** The longest range the server answers; the comparison is the same length. */
export const MAX_RANGE_DAYS = 366;

const MS_DAY = 86_400_000;
const parse = (iso: string): number => {
  const [y, m, d] = iso.split('-').map(Number);
  return Date.UTC(y!, m! - 1, d!);
};
const fmt = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** `YYYY-MM-DD` plus whole days (negative goes back), by calendar. */
export function addDays(iso: string, days: number): string {
  return fmt(parse(iso) + days * MS_DAY);
}

/** Days in the range, both ends counted. */
export function rangeDays(r: DateRange): number {
  return Math.round((parse(r.to) - parse(r.from)) / MS_DAY) + 1;
}

const isIso = (s: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(s) && fmt(parse(s)) === s;

/** The range a preset means on `today` (MYT). `custom` returns the given custom range. */
export function resolvePreset(id: PresetId, today: string, custom?: DateRange): DateRange {
  const dow = new Date(parse(today)).getUTCDay(); // 0 = Sunday
  const monday = addDays(today, -((dow + 6) % 7));
  switch (id) {
    case 'today':
      return { from: today, to: today };
    case 'yesterday': {
      const y = addDays(today, -1);
      return { from: y, to: y };
    }
    case 'thisWeek':
      return { from: monday, to: today };
    case 'lastWeek':
      return { from: addDays(monday, -7), to: addDays(monday, -1) };
    case 'last7':
      return { from: addDays(today, -6), to: today };
    case 'thisMonth':
      return { from: `${today.slice(0, 8)}01`, to: today };
    case 'lastMonth': {
      const first = `${today.slice(0, 8)}01`;
      const last = addDays(first, -1);
      return { from: `${last.slice(0, 8)}01`, to: last };
    }
    case 'last30':
      return { from: addDays(today, -29), to: today };
    case 'custom':
      return custom ?? { from: today, to: today };
  }
}

/** The period of equal length that ends the day before `r` starts. */
export function previousPeriod(r: DateRange): DateRange {
  const n = rangeDays(r);
  return { from: addDays(r.from, -n), to: addDays(r.from, -1) };
}

/** An error sentence for a range the dashboard cannot show, or null. */
export function rangeProblem(r: DateRange): string | null {
  if (!isIso(r.from) || !isIso(r.to)) return 'Choose both dates';
  if (r.to < r.from) return 'The end date is before the start date';
  if (rangeDays(r) > MAX_RANGE_DAYS) return `Choose at most ${MAX_RANGE_DAYS} days`;
  return null;
}

/** `03 Dec – 03 Dec 2026` (the year once when both ends share it). */
export function rangeLabel(r: DateRange): string {
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const part = (iso: string, year: boolean) => `${iso.slice(8, 10)} ${MONTHS[Number(iso.slice(5, 7)) - 1]}${year ? ` ${iso.slice(0, 4)}` : ''}`;
  return r.from.slice(0, 4) === r.to.slice(0, 4)
    ? `${part(r.from, false)} – ${part(r.to, true)}`
    : `${part(r.from, true)} – ${part(r.to, true)}`;
}

/** `03-12-2026`, for file names. */
export const fileDate = (iso: string): string => formatDateDMY(iso).replace(/\//g, '-');

/** `12:15AM`. */
export function timeLabel(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  const suffix = h! < 12 ? 'AM' : 'PM';
  return `${h! % 12 === 0 ? 12 : h! % 12}:${String(m).padStart(2, '0')}${suffix}`;
}

export const windowLabel = (w: TimeWindow): string => `${timeLabel(w.from)}–${timeLabel(w.to)}`;

const pad = (n: number): string => String(n).padStart(2, '0');
/** Every start time, `00:00` to `23:45`, in 15-minute steps. */
export const startOptions = (): string[] => Array.from({ length: 96 }, (_, i) => `${pad(Math.floor(i / 4))}:${pad((i % 4) * 15)}`);
/** Every end time (the last minute counted), `00:14` to `23:59`. */
export const endOptions = (): string[] => Array.from({ length: 96 }, (_, i) => `${pad(Math.floor(i / 4))}:${pad((i % 4) * 15 + 14)}`);

export function windowProblem(w: TimeWindow): string | null {
  return w.to < w.from ? 'The end time is before the start time' : null;
}

export const isFullDay = (w: TimeWindow): boolean => w.from === FULL_DAY.from && w.to === FULL_DAY.to;

/** Every date of the range, oldest first. */
export function eachDay(r: DateRange): string[] {
  return Array.from({ length: rangeDays(r) }, (_, i) => addDays(r.from, i));
}
