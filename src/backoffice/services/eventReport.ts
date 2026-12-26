import { formatDateDMY, formatRM, toMyt, type Sen } from '../../domain';
import type { EventRecord } from '../../domain/events';
import type { Row } from '../data/gateway';
import type { BoDeps } from '../deps';
import { toCsv } from './exportData';
import { listShifts } from './shifts';

/*
 * The figures of one event, or one day of it. A day is one opening of the cash box (bo_event_sales): what is sold after
 * midnight counts on the day the box was opened. The cash comes from the shifts opened on those days.
 */

export interface EventDayCash {
  date: string;
  floatSen: Sen;
  expectedSen: Sen | null;
  countedSen: Sen | null;
  open: boolean;
}

export interface EventReportData {
  event: EventRecord;
  from: string;
  to: string;
  bills: number;
  /** What customers paid, less refunds: the sum of the payment types. */
  takenSen: Sen;
  items: Array<{ item: string; variant: string; qty: number; netSen: Sen; sstSen: Sen }>;
  payments: Array<{ method: string; sales: number; salesSen: Sen; refunds: number; refundedSen: Sen; netSen: Sen }>;
  hours: Array<{ hour: number; bills: number; netSen: Sen }>;
  cash: EventDayCash[];
}

const n = (v: unknown): number => Number(v) || 0;

/** The dates an event covers. A running one reaches today even past its planned last day. */
export function eventRange(event: EventRecord, todayISO: string): { from: string; to: string } {
  const to = event.status === 'running' && todayISO > event.endsOn ? todayISO : event.endsOn;
  return { from: event.startsOn, to };
}

/** `day` narrows the report to one day of the event. */
export async function loadEventReport(deps: BoDeps, event: EventRecord, todayISO: string, day?: string | null): Promise<EventReportData> {
  const range = day ? { from: day, to: day } : eventRange(event, todayISO);
  // Sales are grouped by the cash box they went into, so a day and its cash agree when it closes after midnight.
  const [sales, shifts] = await Promise.all([
    deps.gw.rpc<{ bills?: unknown; items?: Row[]; payments?: Row[]; hours?: Row[] } | null>('bo_event_sales', {
      p_from: range.from,
      p_to: range.to,
    }),
    listShifts(deps, range),
  ]);
  const items = sales?.items ?? [];
  const payments = sales?.payments ?? [];
  const hours = sales?.hours ?? [];

  const byDay = new Map<string, EventDayCash>();
  for (const s of [...shifts].sort((a, b) => a.openedAt.localeCompare(b.openedAt))) {
    const date = toMyt(new Date(s.openedAt)).dateISO;
    const open = s.closedAt === null;
    const d = byDay.get(date) ?? { date, floatSen: 0, expectedSen: 0, countedSen: 0, open: false };
    d.floatSen += s.openingFloatSen;
    d.open ||= open;
    d.expectedSen = d.expectedSen === null || s.expectedCashSen === null ? null : d.expectedSen + s.expectedCashSen;
    d.countedSen = d.countedSen === null || s.countedCashSen === null ? null : d.countedSen + s.countedCashSen;
    byDay.set(date, d);
  }

  const payRows = payments.map((r) => ({
    method: String(r.method ?? ''),
    sales: n(r.sales),
    salesSen: n(r.salesSen),
    refunds: n(r.refunds),
    refundedSen: n(r.refundedSen),
    netSen: n(r.netSen),
  }));
  return {
    event,
    ...range,
    bills: n(sales?.bills),
    takenSen: payRows.reduce((a, r) => a + r.netSen, 0),
    items: items
      .map((r) => ({ item: String(r.item ?? ''), variant: String(r.variant ?? ''), qty: n(r.qty), netSen: n(r.netSen), sstSen: n(r.sstSen) }))
      .sort((a, b) => b.qty - a.qty || b.netSen - a.netSen || a.item.localeCompare(b.item)),
    payments: payRows,
    hours: hours.map((r) => ({ hour: parseInt(String(r.hour), 10) || 0, bills: n(r.bills), netSen: n(r.netSen) })).sort((a, b) => a.hour - b.hour),
    cash: [...byDay.values()],
  };
}

export const itemLabel = (i: { item: string; variant: string }): string => (i.variant ? `${i.item} (${i.variant})` : i.item);
export const hourLabel = (h: number): string => `${h % 12 || 12}${h < 12 ? 'am' : 'pm'}`;
export const cashDifference = (d: EventDayCash): Sen | null =>
  d.countedSen === null || d.expectedSen === null ? null : d.countedSen - d.expectedSen;

const money = (header: string, key: string) => ({ key, header, money: true });
const col = (header: string, key: string) => ({ key, header });

/** toCsv writes money cells as they are: they go in as ringgit. */
const csvTable = (rows: object[], columns: Array<{ key: string; header: string; money?: boolean }>): string =>
  toCsv(
    rows.map((r) => {
      const out: Row = { ...(r as Row) };
      for (const c of columns) if (c.money && typeof out[c.key] === 'number') out[c.key] = (out[c.key] as number) / 100;
      return out;
    }),
    columns,
  ).replace(/^\ufeff/, '');

/** One spreadsheet file with every table. Cells are formula-safe (toCsv); one byte order mark, for Excel. */
export function eventCsv(data: EventReportData): string {
  const sections = [
    csvTable(
      [{ event: data.event.name, from: data.from, to: data.to, bills: data.bills, taken: data.takenSen }],
      [col('Event', 'event'), col('From', 'from'), col('To', 'to'), col('Bills', 'bills'), money('Taken after refunds (RM)', 'taken')],
    ),
    csvTable(data.items, [col('Item', 'item'), col('Variant', 'variant'), col('Qty sold', 'qty'), money('Sales before SST (RM)', 'netSen'), money('SST (RM)', 'sstSen')]),
    csvTable(data.payments, [col('Paid by', 'method'), col('Sales', 'sales'), money('Sales (RM)', 'salesSen'), col('Refunds', 'refunds'), money('Refunded (RM)', 'refundedSen'), money('Total (RM)', 'netSen')]),
    csvTable(data.hours.map((h) => ({ ...h, hour: hourLabel(h.hour) })), [col('Hour', 'hour'), col('Bills', 'bills'), money('Sales (RM)', 'netSen')]),
    csvTable(
      data.cash.map((d) => ({ ...d, diff: cashDifference(d) })),
      [col('Day', 'date'), money('Starting cash (RM)', 'floatSen'), money('Cash expected (RM)', 'expectedSen'), money('Cash counted (RM)', 'countedSen'), money('Difference (RM)', 'diff')],
    ),
  ];
  return `\ufeff${sections.join('\r\n')}`;
}

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const table = (head: string[], rows: string[][]): string =>
  `<table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows
    .map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`)
    .join('')}</tbody></table>`;

const orDash = (s: Sen | null): string => (s === null ? '-' : formatRM(s));

/** The end-of-event summary as a page of its own, for printing or sharing. No scripts, nothing fetched. */
export function eventSummaryHtml(data: EventReportData): string {
  const best = data.items.slice(0, 5);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${esc(data.event.name)}</title>
<style>
body{max-width:720px;margin:24px auto;padding:0 16px;background:#fff}
.slip{font:16px/1.4 system-ui,sans-serif;color:#111}.slip h1{margin-bottom:0}.slip .big{font-size:40px;font-weight:700;margin:16px 0 0}.slip table{width:100%;border-collapse:collapse;margin:8px 0 24px}.slip th,.slip td{text-align:left;padding:6px 4px;border-bottom:1px solid #ddd}.slip td+td,.slip th+th{text-align:right}
</style></head><body><div class="slip">
<h1>${esc(data.event.name)}</h1>
<p>${esc(formatDateDMY(data.from))} to ${esc(formatDateDMY(data.to))}</p>
<p class="big">${esc(formatRM(data.takenSen))}</p>
<p>taken after refunds, from ${data.bills} bills</p>
<h2>Best sellers</h2>
${table(['Item', 'Sold'], best.map((i) => [itemLabel(i), String(i.qty)]))}
<h2>How people paid</h2>
${table(['Paid by', 'Total'], data.payments.map((p) => [p.method, formatRM(p.netSen)]))}
<h2>Cash each day</h2>
${table(['Day', 'Expected', 'Counted', 'Difference'], data.cash.map((d) => [formatDateDMY(d.date), orDash(d.expectedSen), orDash(d.countedSen), orDash(cashDifference(d))]))}
<h2>Everything sold</h2>
${table(['Item', 'Qty', 'Sales before SST'], data.items.map((i) => [itemLabel(i), String(i.qty), formatRM(i.netSen)]))}
</div></body></html>`;
}

export const eventFileName = (data: EventReportData, ext: string): string =>
  `${data.event.name.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '') || 'event'}-${data.from}.${ext}`;
