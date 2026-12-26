import { toMyt } from '../../../domain';

const pad = (n: number): string => String(n).padStart(2, '0');

/** An ISO instant as MYT date and time, as the form fields show them. */
export function mytParts(iso: string): { date: string; time: string } {
  const t = toMyt(new Date(iso));
  return { date: t.dateISO, time: `${pad(Math.floor(t.minutes / 60))}:${pad(t.minutes % 60)}` };
}
