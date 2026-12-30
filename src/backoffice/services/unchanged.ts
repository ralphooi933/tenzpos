// A form that saves a whole record must not put back what someone else changed since it was loaded.
import { ValidationError } from '../../counter/services/errors';

export const CHANGED_SINCE_LOAD = 'Someone else changed this. Reload to see it.';

/** The record as text, keys in a fixed order, so two readings of the same thing are equal. */
export const snapshot = (record: unknown): string =>
  JSON.stringify(record, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  ) ?? '';

/**
 * Refuses the save when what is stored now differs from what the form loaded, unless it is already what is being
 * saved (`saving`, in the same shape): that is this person's own save whose answer was lost, so it goes through.
 */
export function assertUnchanged(was: string, now: unknown, saving?: unknown): void {
  const stored = snapshot(now);
  if (was !== stored && (saving === undefined || snapshot(saving) !== stored)) throw new ValidationError(CHANGED_SINCE_LOAD);
}
