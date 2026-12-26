/* Months, quarters, financial years and SST periods as date spans (YYYY-MM-DD), counted back from a day. */

export interface Span { from: string; to: string }

const iso = (y: number, m: number, d: number): string => new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
/** The first day of a month and the last day of the month `months - 1` later. Months count from 1 and may run over a year. */
export const monthsSpan = (y: number, m: number, months: number): Span => ({ from: iso(y, m, 1), to: iso(y, m + months, 0) });

export type PeriodKind = 'month' | 'quarter' | 'year';

const LENGTH: Record<PeriodKind, number> = { month: 1, quarter: 3, year: 12 };

/** The period of this kind holding `day`, then `back` periods earlier. Quarters and years follow the financial year. */
export function periodOf(kind: PeriodKind, day: string, fyStartMonth: number, back = 0): Span {
  const [y, m] = day.split('-').map(Number) as [number, number];
  const n = LENGTH[kind];
  const fyYear = m >= fyStartMonth ? y : y - 1;
  const intoYear = (m - fyStartMonth + 12) % 12;
  const start = fyStartMonth + intoYear - (intoYear % n) - back * n;
  return monthsSpan(fyYear, start, n);
}

/**
 * SST return periods are two calendar months. `firstMonth` 1: January-February, March-April... 2: February-March... (the
 * month the shop's own periods start in). Returns the period holding `day`, then `back` periods earlier.
 */
export function sstPeriod(day: string, firstMonth: 1 | 2, back = 0): Span {
  const [y, m] = day.split('-').map(Number) as [number, number];
  const start = m - ((m - firstMonth + 12) % 2) - back * 2;
  return monthsSpan(y, start, 2);
}
