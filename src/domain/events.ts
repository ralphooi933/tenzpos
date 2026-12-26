// The Event edition's shared types and rules (a short event: a market, bazaar or pop-up).
import type { Sen } from './money';

export interface EventRecord {
  id: string;
  name: string;
  /** MYT dates, `YYYY-MM-DD`, both inclusive. */
  startsOn: string;
  endsOn: string;
  /** The cash put in the box at the start of each day. */
  floatSen: Sen;
  status: 'running' | 'ended';
  deviceId: string;
  openedBy: string | null;
  closedBy: string | null;
  startedAt: string;
  endedAt: string | null;
  version: number;
}

/** An item as one event sold it: its price then, and "I brought N" (null = not counted). */
export interface EventItem {
  /** `${eventId}:${variantId}` */
  id: string;
  eventId: string;
  variantId: string;
  priceSen: Sen;
  brought: number | null;
}

export const EVENT_NAME_MAX = 60;
export const EVENT_MAX_DAYS = 62;
export const COUNT_MAX = 100_000;
/** The reason on the stock movements a count writes: they set what was brought, so they are not counted again. */
export const EVENT_COUNT_REASON = 'Event count';

/** What the counter shows for a counted item. */
export interface EventLeft {
  /** Sold by weight: brought and left are grams, and the seller types kilograms. */
  weighed?: boolean;
  brought: number;
  left: number;
  low: boolean;
  soldOut: boolean;
}

/** What the seller typed ("I brought N", kilograms for a weighed item) as stored: units, or grams. Null: not a number to take. */
export function storedCount(typed: number, weighed: boolean): number | null {
  const n = weighed ? Math.round(typed * 1000) : typed;
  if (!Number.isFinite(typed) || !Number.isInteger(n) || n < 0 || n > COUNT_MAX) return null;
  return weighed && Math.abs(n - typed * 1000) > 1e-6 ? null : n;
}

/** A stored count as the seller says it: "3", or "2.5 kg". */
export const countText = (n: number, weighed: boolean): string => (weighed ? `${n / 1000} kg` : String(n));

/** `changes` is the sum of the ledger quantities since the event started (sales are negative), without the counts themselves. */
export function eventLeft(brought: number, changes: number, lowThreshold: number): EventLeft {
  const left = brought + changes;
  const warnAt = Math.max(lowThreshold, Math.ceil(brought / 10));
  return { brought, left, soldOut: left <= 0, low: left > 0 && left <= warnAt };
}

/** Why the event's details cannot be saved, in plain words, or null. */
export function eventProblem(e: { name: string; startsOn: string; endsOn: string; floatSen: number }): string | null {
  const name = e.name.trim();
  if (name === '') return 'Give your event a name';
  if (name.length > EVENT_NAME_MAX) return `Keep the name to ${EVENT_NAME_MAX} letters or fewer`;
  if (/[<>\u0000-\u001f]/.test(name)) return 'The name cannot use < or >';
  const from = Date.parse(`${e.startsOn}T00:00:00Z`);
  const to = Date.parse(`${e.endsOn}T00:00:00Z`);
  if (Number.isNaN(from) || Number.isNaN(to)) return 'Choose the first and last day';
  if (to < from) return 'The last day is before the first day';
  if ((to - from) / 86_400_000 >= EVENT_MAX_DAYS) return `An event can be at most ${EVENT_MAX_DAYS} days`;
  if (!Number.isSafeInteger(e.floatSen) || e.floatSen < 0 || e.floatSen > 100_000_000) return 'Check the starting cash';
  return null;
}
