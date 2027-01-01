// When a backup runs, how old is too old, and which old copies are thrown away. No side effects, so it is all testable.
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
/** Nobody has touched the tablet for this long: the daily backup may run. */
export const IDLE_FOR = 2 * MIN;
/** After a failure, wait this long before trying again by itself. */
export const RETRY_AFTER = 15 * MIN;
export const WARN_AFTER = 2 * DAY;
export const URGENT_AFTER = 7 * DAY;
export const KEEP_DAILY = 14;
export const KEEP_WEEKLY = 8;

/** How far ahead of now a time may be (a clock that was nudged) before one of the two clocks is taken to be wrong. */
export const SKEW = 10 * MIN;

const time = (iso: string | null | undefined): number => (iso ? Date.parse(iso) : 0);
/** Dated later than now: this device's clock has fallen back, or was wrong when the time was written. */
export const ahead = (iso: string | null | undefined, now: Date): boolean => time(iso) > now.getTime() + SKEW;
/** Null for a time that cannot be trusted. */
const past = (iso: string | null, now: Date): string | null => (ahead(iso, now) ? null : iso);
const pad = (n: number): string => String(n).padStart(2, '0');
/** The calendar day on the tablet's own clock. */
export const dayKey = (d: Date): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** The Monday of the week. */
export const weekKey = (d: Date): string => dayKey(new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7)));

export interface Schedule {
  now: Date;
  /** When the data of the last good backup was read. */
  lastSnapshotAt: string | null;
  lastAttemptAt: string | null;
  failed: boolean;
  lastShiftClosedAt: string | null;
  idleMs: number;
  selling: boolean;
}

export function dueReason(s: Schedule): 'shift' | 'daily' | null {
  if (s.selling) return null;
  const attempt = past(s.lastAttemptAt, s.now);
  if (s.failed && attempt !== null && s.now.getTime() - time(attempt) < RETRY_AFTER) return null;
  const snapshot = past(s.lastSnapshotAt, s.now);
  if (time(past(s.lastShiftClosedAt, s.now)) > time(snapshot)) return 'shift';
  const today = snapshot !== null && dayKey(new Date(snapshot)) === dayKey(s.now);
  return !today && s.idleMs >= IDLE_FOR ? 'daily' : null;
}

export type Health = 'ok' | 'warn' | 'urgent';

/** `since` is when backup first became the owner's job (the shop's first start), used while there is no backup at all. */
export function health(now: Date, lastGoodAt: string | null, since: string): Health {
  // A date in the future says nothing about how old the backup is.
  if (ahead(lastGoodAt ?? since, now)) return 'warn';
  const age = now.getTime() - time(lastGoodAt ?? since);
  return age > URGENT_AFTER ? 'urgent' : age > WARN_AFTER ? 'warn' : 'ok';
}

export function when(iso: string, now: Date): string {
  const d = new Date(iso);
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (dayKey(d) === dayKey(now)) return `today ${clock}`;
  if (dayKey(d) === dayKey(new Date(now.getTime() - DAY))) return `yesterday ${clock}`;
  return `${d.getDate()} ${d.toLocaleString('en-GB', { month: 'short' })} ${clock}`;
}

/**
 * When a backup was made, from its file name (the device's own clock). The file's own date is that of the last copying, and
 * a folder moved to a new stick would make all of them look like today's. Null: not one of our names.
 */
export function madeAt(name: string): string | null {
  const m = /-(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(?:-L[0-9a-f]{8})?(?: \(\d+\))?\.tenzpos$/.exec(name);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  const at = new Date(y, mo - 1, d, h, mi);
  return at.getMonth() === mo - 1 && at.getDate() === d ? at.toISOString() : null;
}

export interface Stored {
  id: string;
  createdAt: string;
  /** Complete: the stored size is what was sent. Only good copies count. */
  good: boolean;
}

/**
 * What to delete: everything except the newest good copy of each of the last 14 days and of each of the last 8 weeks that have
 * one. The newest good copy is always among those. Copies that are not good are removed only when a newer good one exists.
 *
 * `justMade` is never deleted, whatever its date says. With `now`, nothing at all is deleted while another copy is dated later
 * than now: one of the clocks is wrong, so the dates cannot say which copy is older.
 */
export function prune<T extends Stored>(all: T[], opts: { now?: Date; justMade?: (f: T) => boolean } = {}): T[] {
  const justMade = opts.justMade ?? (() => false);
  if (opts.now && all.some((f) => !justMade(f) && ahead(f.createdAt, opts.now!))) return [];
  const sorted = [...all].sort((a, b) => time(b.createdAt) - time(a.createdAt));
  const days = new Set<string>();
  const weeks = new Set<string>();
  const keep = new Set<string>();
  for (const f of sorted.filter((f) => f.good)) {
    const d = new Date(f.createdAt);
    if (!days.has(dayKey(d)) && days.size < KEEP_DAILY) {
      days.add(dayKey(d));
      keep.add(f.id);
    }
    if (!weeks.has(weekKey(d)) && weeks.size < KEEP_WEEKLY) {
      weeks.add(weekKey(d));
      keep.add(f.id);
    }
  }
  const newestGood = sorted.find((f) => f.good);
  if (!newestGood) return [];
  return sorted.filter((f) => !keep.has(f.id) && !justMade(f) && (f.good || time(f.createdAt) < time(newestGood.createdAt)));
}
