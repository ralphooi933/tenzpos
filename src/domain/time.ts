const MYT_OFFSET_MS = 8 * 3600_000;

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Parses an ISO instant that carries an explicit offset (Z or ±HH:MM). Anything else,
 * including date-only or offset-less strings (which Date.parse reads in host time), is NaN.
 */
export function parseInstant(s: string): number {
  return INSTANT.test(s) ? Date.parse(s) : NaN;
}

/**
 * The half-open UTC range [startUtc, endUtc) of a MYT calendar day (`YYYY-MM-DD`), as ISO strings
 * comparable with stored `toISOString()` timestamps.
 */
export function mytDayBoundsUtc(dateISO: string): { startUtc: string; endUtc: string } {
  const start = Date.parse(`${dateISO}T00:00:00.000Z`) - MYT_OFFSET_MS;
  return { startUtc: new Date(start).toISOString(), endUtc: new Date(start + 24 * 3600_000).toISOString() };
}

export function toMyt(now: Date): { dateISO: string; dayOfWeek: number; minutes: number } {
  const d = new Date(now.getTime() + MYT_OFFSET_MS);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return {
    dateISO: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
    dayOfWeek: d.getUTCDay(),
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
  };
}

/**
 * The UTC ISO instant of a MYT wall time (`YYYY-MM-DD`, `HH:MM`), or null for a malformed value or
 * an impossible date or time (30 Feb, month 13, 24:00). Checked by round-tripping through `toMyt`,
 * so a date that `Date` would silently roll over is refused.
 */
export function mytInstant(dateISO: string, hhmm: string): string | null {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateISO);
  const t = /^(\d{2}):(\d{2})$/.exec(hhmm);
  if (!d || !t) return null;
  const hour = Number(t[1]);
  const minute = Number(t[2]);
  if (hour > 23 || minute > 59) return null;
  const ms = Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]), hour, minute) - MYT_OFFSET_MS;
  if (Number.isNaN(ms)) return null;
  const back = toMyt(new Date(ms));
  if (back.dateISO !== dateISO || back.minutes !== hour * 60 + minute) return null;
  return new Date(ms).toISOString();
}

/** `2026-11-25` as `25/11/2026`, the only numeric date format people see. Anything else comes back unchanged. */
export function formatDateDMY(dateISO: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateISO);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : dateISO;
}

/** An ISO instant as `25/11/2026 10:00` in Malaysia time. Empty for an unparseable instant. */
export function formatDateTimeDMY(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '';
  const { dateISO, minutes } = toMyt(new Date(ms));
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${formatDateDMY(dateISO)} ${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

/** Minutes past the hour a pickup may start on. */
export const PICKUP_MINUTES: readonly number[] = [0, 15, 30, 45];

/** True when a pickup instant falls exactly on :00, :15, :30 or :45 in Malaysia time (no seconds or milliseconds). */
export function isQuarterHourPickup(iso: string): boolean {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms) || ms % 60_000 !== 0) return false; // seconds and milliseconds must be zero
  return PICKUP_MINUTES.includes(toMyt(new Date(ms)).minutes % 60);
}
