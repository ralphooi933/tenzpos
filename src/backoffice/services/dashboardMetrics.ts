import type { BoDeps } from '../deps';
import { eachDay, rangeDays, type DateRange, type TimeWindow } from './dashboardPeriod';

/** The figures of one slice (the whole period, one day, one hour or one payment method). Money is sen. */
export interface Bucket {
  billCount: number;
  billNettSen: number;
  itemCount: number;
  discountSen: number;
  sstSen: number;
  voidCount: number;
  refundsSen: number;
  refundCount: number;
  unpaidCount: number;
  unpaidSen: number;
  serviceChargeSen: number;
}

export type Method = string;

export interface DashboardMetrics {
  totals: Bucket;
  byDay: Array<Bucket & { date: string }>;
  byHour: Array<Bucket & { hour: number }>;
  byMethod: Array<Bucket & { method: string; name?: string }>;
  byItem: Array<{ variantId: string; name: string; qty: number; netSen: number }>;
  byCategory: Array<{ id: string; name: string; qty: number; netSen: number }>;
  byDiscount: Array<{ key: string; name: string; discountSen: number; count: number }>;
}

export type MetricKey =
  | 'billCount' | 'billNett' | 'itemCount' | 'discount' | 'sst' | 'avgBill' | 'voidCount' | 'refunds' | 'unpaid' | 'serviceCharge';

export interface MetricDef {
  key: MetricKey;
  label: string;
  /** File-name part. */
  slug: string;
  kind: 'money' | 'count';
  value: (b: Bucket) => number;
  /** A rise is bad news (shown red). */
  worseWhenUp?: boolean;
}

export const METRICS: MetricDef[] = [
  { key: 'billCount', label: 'Bill count', slug: 'bill-count', kind: 'count', value: (b) => b.billCount },
  { key: 'billNett', label: 'Bill nett', slug: 'bill-nett', kind: 'money', value: (b) => b.billNettSen },
  { key: 'itemCount', label: 'Item count', slug: 'item-count', kind: 'count', value: (b) => b.itemCount },
  { key: 'discount', label: 'Discount', slug: 'discount', kind: 'money', value: (b) => b.discountSen },
  { key: 'sst', label: 'SST', slug: 'sst', kind: 'money', value: (b) => b.sstSen },
  { key: 'avgBill', label: 'Average bill', slug: 'average-bill', kind: 'money', value: (b) => (b.billCount === 0 ? 0 : Math.round(b.billNettSen / b.billCount)) },
  { key: 'voidCount', label: 'Void bill count', slug: 'void-bill-count', kind: 'count', value: (b) => b.voidCount, worseWhenUp: true },
  { key: 'refunds', label: 'Refunds', slug: 'refunds', kind: 'money', value: (b) => b.refundsSen, worseWhenUp: true },
  { key: 'unpaid', label: 'Unpaid pre-orders', slug: 'unpaid-pre-orders', kind: 'count', value: (b) => b.unpaidCount },
];

const SERVICE_CHARGE: MetricDef = { key: 'serviceCharge', label: 'Service charge', slug: 'service-charge', kind: 'money', value: (b) => b.serviceChargeSen };

/** The key figures to show: the service charge only for a period (or the one compared with) that has any. */
export function metricsFor(...totals: Array<Bucket | null | undefined>): MetricDef[] {
  if (!totals.some((t) => t && t.serviceChargeSen !== 0)) return METRICS;
  const at = METRICS.findIndex((m) => m.key === 'sst') + 1;
  return [...METRICS.slice(0, at), SERVICE_CHARGE, ...METRICS.slice(at)];
}

export const metricDef = (key: MetricKey): MetricDef => (key === 'serviceCharge' ? SERVICE_CHARGE : METRICS.find((m) => m.key === key)!);

export const METHOD_LABELS: Record<string, string> = { cash: 'Cash', duitnow: 'DuitNow', tng: 'E-wallet', card: 'Card', credit: 'Store credit', deposit: 'Deposit' };

/** What a payment method row is called: the shop's own name for the type, else the old name, else the id. */
export const methodLabel = (m: { method: string; name?: string }): string => (m.name && m.name !== '' ? m.name : (METHOD_LABELS[m.method] ?? m.method));

const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const s = (v: unknown): string => (typeof v === 'string' ? v : '');
type Raw = Record<string, unknown>;
const arr = (v: unknown): Raw[] => (Array.isArray(v) ? (v as Raw[]) : []);

export function emptyBucket(): Bucket {
  return { billCount: 0, billNettSen: 0, itemCount: 0, discountSen: 0, sstSen: 0, voidCount: 0, refundsSen: 0, refundCount: 0, unpaidCount: 0, unpaidSen: 0, serviceChargeSen: 0 };
}

const bucket = (r: Raw | undefined): Bucket => ({
  billCount: n(r?.billCount), billNettSen: n(r?.billNettSen), itemCount: n(r?.itemCount), discountSen: n(r?.discountSen),
  sstSen: n(r?.sstSen), voidCount: n(r?.voidCount), refundsSen: n(r?.refundsSen), refundCount: n(r?.refundCount),
  unpaidCount: n(r?.unpaidCount), unpaidSen: n(r?.unpaidSen), serviceChargeSen: n(r?.serviceChargeSen),
});

export function parseMetrics(raw: unknown): DashboardMetrics {
  const r = (raw ?? {}) as Raw;
  return {
    totals: bucket(r.totals as Raw | undefined),
    byDay: arr(r.byDay).map((d) => ({ ...bucket(d), date: s(d.date) })),
    byHour: arr(r.byHour).map((d) => ({ ...bucket(d), hour: n(d.hour) })),
    byMethod: arr(r.byMethod).map((d) => ({ ...bucket(d), method: s(d.method), name: s(d.name) })),
    byItem: arr(r.byItem).map((d) => ({ variantId: s(d.variantId), name: s(d.name), qty: n(d.qty), netSen: n(d.netSen) })),
    byCategory: arr(r.byCategory).map((d) => ({ id: s(d.id), name: s(d.name), qty: n(d.qty), netSen: n(d.netSen) })),
    byDiscount: arr(r.byDiscount).map((d) => ({ key: s(d.key), name: s(d.name), discountSen: n(d.discountSen), count: n(d.count) })),
  };
}

/** One `bo_dashboard` call. */
export async function loadMetrics(deps: BoDeps, range: DateRange, window: TimeWindow, outletId?: string | null): Promise<DashboardMetrics> {
  // One outlet: the overload with an outlet. Every outlet (or a shop with one): the call as it always was.
  const raw = await deps.gw.rpc<unknown>('bo_dashboard', {
    p_from: range.from, p_to: range.to, p_time_from: window.from, p_time_to: window.to,
    ...(outletId ? { p_outlet: outletId } : {}),
  });
  return parseMetrics(raw);
}

/** Percent change from `prev` to `cur`, one decimal; null when there is nothing to compare with (prev is 0, cur is not). */
export function changePct(cur: number, prev: number): number | null {
  if (prev === 0) return cur === 0 ? 0 : null;
  return Math.round(((cur - prev) / prev) * 1000) / 10;
}

export interface Slice {
  /** `2026-12-03` or `9` (an hour). */
  key: string;
  bucket: Bucket;
}

/** A single-day range is shown by hour (0 to 23), any other by day; every slot is there, zeros filled. */
export function slices(range: DateRange, m: DashboardMetrics): { by: 'hour' | 'day'; slices: Slice[] } {
  if (rangeDays(range) === 1) {
    const byHour = new Map(m.byHour.map((h) => [h.hour, h]));
    return { by: 'hour', slices: Array.from({ length: 24 }, (_, h) => ({ key: String(h), bucket: byHour.get(h) ?? emptyBucket() })) };
  }
  const byDay = new Map(m.byDay.map((d) => [d.date, d]));
  return { by: 'day', slices: eachDay(range).map((date) => ({ key: date, bucket: byDay.get(date) ?? emptyBucket() })) };
}
