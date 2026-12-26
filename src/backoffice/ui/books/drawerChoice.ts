import type { ShiftCash, TillItem } from '../../services/moneyBooks';

const daysApart = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;

/**
 * What the money form does about the till before the person touches it. Nothing is guessed: only these two are chosen for them,
 * - `found`: the one open cash in or out of exactly this amount within three days;
 * - `counted` (also `found`): else the count of a closing to ask about, when exactly one of those counts is out by exactly this
 *   amount the same way.
 * Otherwise `ask` lists the closings to ask about: did the money move before those counts, or after one of them? They are the
 * closings the server marks as usual (none while a shift is open; several when several outlets closed lately), from their own
 * day on. None left: nothing is asked.
 */
export function drawerChoice(all: TillItem[], shifts: ShiftCash[], dir: 'out' | 'in', sen: number | null, date: string) {
  const items = all.filter((i) => (i.sen < 0) === (dir === 'out'));
  const usual = sen ? shifts.filter((s) => s.usual && date >= s.day) : [];
  const near = items.filter((i) => i.kind === 'cash' && i.openSen === sen && daysApart(i.day, date) <= 3);
  const short = near.length === 0 ? usual.filter((s) => items.some((i) => i.kind === 'count' && i.id === s.id && i.openSen === sen)) : [];
  const counted = short.length === 1 ? short[0] : undefined;
  const found = near.length === 1 ? near[0] : counted && items.find((i) => i.kind === 'count' && i.id === counted.id);
  return { items, found, counted, ask: found ? [] : usual };
}
