import { formatDateDMY, parseInstant, toMyt } from '../../domain';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const pad = (n: number): string => String(n).padStart(2, '0');

/** The MYT date (YYYY-MM-DD) of an instant. */
export const pickupDate = (pickupAt: string): string => toMyt(new Date(parseInstant(pickupAt))).dateISO;

/** MYT clock time of a pickup, e.g. 14:30. */
export function timeText(pickupAt: string): string {
  const t = toMyt(new Date(parseInstant(pickupAt)));
  return `${pad(Math.floor(t.minutes / 60))}:${pad(t.minutes % 60)}`;
}

/** MYT date and time, e.g. 25/11/2026 14:30. */
export function whenText(pickupAt: string): string {
  return `${formatDateDMY(pickupDate(pickupAt))} ${timeText(pickupAt)}`;
}

/** Short MYT date and time, e.g. 28 Nov 10:00. */
export function shortWhen(pickupAt: string): string {
  const [, m, d] = pickupDate(pickupAt).split('-');
  return `${Number(d)} ${MONTHS[Number(m) - 1]} ${timeText(pickupAt)}`;
}

/** The pickup instant for a MYT date (YYYY-MM-DD) and time (HH:MM). */
export function pickupAtFor(date: string, time: string): string {
  return `${date}T${time}:00+08:00`;
}
