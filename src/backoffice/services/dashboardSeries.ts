import type { BoDeps } from '../deps';
import { eachDay, rangeDays, type DateRange, type TimeWindow } from './dashboardPeriod';
import { formatDateDMY } from '../../domain/time';

export type TrendView = 'day' | 'hour' | 'dow' | 'item' | 'category';
export type Grain = 'day' | 'hour' | 'dow';
export type SeriesMeasure = 'sen' | 'qty' | 'bills';

export interface SeriesQuery {
  group: Grain;
  itemId?: string | null;
  categoryId?: string | null;
  /** One outlet's sales only; absent or null is every outlet. */
  outletId?: string | null;
}

export interface SeriesRow {
  sen: number;
  qty: number;
  bills: number;
}

export interface SeriesSlot extends SeriesRow {
  /** `2026-12-03`, `9` or `1` (Monday). */
  key: string;
  label: string;
  full: string;
}

export const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const pad = (n: number): string => String(n).padStart(2, '0');
export const hourText = (h: number): string => `${h % 12 === 0 ? 12 : h % 12}${h < 12 ? 'AM' : 'PM'}`;

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** The grain a view is drawn in: item and category follow the range (hour for one day), the rest are their own. */
export function grainOf(view: TrendView, range: DateRange): Grain {
  if (view === 'item' || view === 'category') return rangeDays(range) === 1 ? 'hour' : 'day';
  return view;
}

/** One `bo_sales_series` call: a map from slot key to its figures. */
export async function loadSeries(deps: BoDeps, range: DateRange, window: TimeWindow, q: SeriesQuery): Promise<Map<string, SeriesRow>> {
  const raw = await deps.gw.rpc<unknown>('bo_sales_series', {
    p_from: range.from, p_to: range.to, p_time_from: window.from, p_time_to: window.to,
    p_group: q.group, p_item_id: q.itemId ?? null, p_category_id: q.categoryId ?? null,
    ...(q.outletId ? { p_outlet: q.outletId } : {}),
  });
  const out = new Map<string, SeriesRow>();
  for (const r of Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : []) {
    out.set(String(r.key), { sen: num(r.sen), qty: num(r.qty), bills: num(r.bills) });
  }
  return out;
}

/** Every slot of the grain, in order, zeros filled (all 24 hours, Monday to Sunday, or each date of the range). */
export function seriesSlots(grain: Grain, range: DateRange, rows: Map<string, SeriesRow>): SeriesSlot[] {
  const zero: SeriesRow = { sen: 0, qty: 0, bills: 0 };
  if (grain === 'hour') {
    return Array.from({ length: 24 }, (_, h) => ({
      key: String(h), label: hourText(h), full: `${pad(h)}:00–${pad(h)}:59`, ...(rows.get(String(h)) ?? zero),
    }));
  }
  if (grain === 'dow') {
    return DAY_NAMES.map((name, i) => ({
      key: String(i + 1), label: name.slice(0, 3), full: name, ...(rows.get(String(i + 1)) ?? zero),
    }));
  }
  return eachDay(range).map((date) => ({
    key: date, label: formatDateDMY(date).slice(0, 5), full: formatDateDMY(date), ...(rows.get(date) ?? zero),
  }));
}
