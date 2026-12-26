import { formatDateTimeDMY, mytInstant, toMyt } from '../domain/time';
import type { BoDeps } from './deps';

/** `25/11/2026 10:00`: an ISO instant shown in Malaysia time. Empty for an unparseable instant. */
export const formatMytDateTime = formatDateTimeDMY;

/** Today's business date (`YYYY-MM-DD`) in Malaysia time. */
export function todayMyt(deps: Pick<BoDeps, 'now'>): string {
  return toMyt(deps.now()).dateISO;
}

/** A percentage typed as people type it (`12.5`, `12.5%`) as basis points; null when not 0.01 to 100 with up to two decimals. */
export function parsePercentBp(text: string): number | null {
  const m = /^(\d*)(?:\.(\d{1,2}))?$/.exec(text.trim().replace(/\s*%$/, '').trim());
  if (!m || (m[1] === '' && m[2] === undefined)) return null;
  const bp = Number(m[1] || '0') * 100 + Number((m[2] ?? '').padEnd(2, '0'));
  return bp >= 1 && bp <= 10000 ? bp : null;
}

/** Basis points as a percentage without the sign (`1250` gives `12.5`); the inverse of `parsePercentBp`. */
export function formatBp(bp: number): string {
  return String(bp / 100);
}

/** The instant a MYT calendar day starts, or null when the date is not real. */
export function mytDayStart(dateISO: string): string | null {
  return mytInstant(dateISO, '00:00');
}

/** The instant the day AFTER a MYT calendar day starts: the exclusive end of "through this date". Null when not real. */
export function mytDayAfter(dateISO: string): string | null {
  const start = mytDayStart(dateISO);
  return start === null ? null : new Date(Date.parse(start) + 24 * 3600_000).toISOString();
}

/** The last MYT calendar day inside a half-open range that ends at `endsAtIso`. */
export function mytLastDay(endsAtIso: string): string {
  return toMyt(new Date(Date.parse(endsAtIso) - 1)).dateISO;
}
