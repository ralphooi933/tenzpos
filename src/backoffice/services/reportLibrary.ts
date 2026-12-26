import type { Feature } from '../../shared/mode';
import { ValidationError } from '../../counter/services/errors';
import { formatDateDMY } from '../../domain';
import type { Row } from '../data/gateway';
import type { BoDeps } from '../deps';
import { mytDayStart } from '../format';
import { loadExcelJs, neutraliseFormula, safeCell, toCsv, type CsvColumn } from './exportData';
import { addDays } from './dashboardPeriod';

export { addDays };

/*
 * The report library: what each report shows, loading it through bo_report, comparing it with the period before, and writing
 * it to CSV and Excel. Money is in sen until it is written to a file.
 */

export type ColumnType = 'text' | 'date' | 'int' | 'num' | 'money' | 'pct';

export interface ReportColumn {
  key: string;
  label: string;
  type: ColumnType;
  /** The total row's value: sum the column (default for money and int), work it out from other totals, or leave it empty. */
  total?: 'sum' | 'none' | ((totals: Record<string, number>) => number | null);
}

export interface ReportDef {
  id: string;
  group: ReportGroup;
  /** Listed only while the app's edition has this. */
  feature?: Feature;
  title: string;
  about: string;
  /** The bo_report name, when it differs from the id. */
  server?: string;
  columns: ReportColumn[];
  /** Columns compared with the previous period; rows are matched by date or by the server's key. Absent = no comparison. */
  compare?: string[];
  /** Shows stock as it is now: no dates. */
  snapshot?: boolean;
  /** The figures are not kept per outlet. */
  noOutlet?: boolean;
  /** Only for a shop with more than one outlet. */
  multiOutlet?: boolean;
}

export const REPORT_GROUPS = ['Sales', 'Money', 'Stock', 'Purchasing', 'Members', 'Tables and orders'] as const;
export type ReportGroup = (typeof REPORT_GROUPS)[number];

export const MAX_DAYS = 366;

type Total = ReportColumn['total'];
const col = (type: ColumnType) => (key: string, label: string, total?: Total): ReportColumn => ({ key, label, type, ...(total ? { total } : {}) });
const text = col('text');
const int = col('int');
const money = col('money');
const num = col('num');
const pct = col('pct');
const date = col('date')('date', 'Date');

const average = (sum: string, count: string): Total => (t) => (t[count] ? Math.round(t[sum]! / t[count]!) : 0);
const bills = int('bills', 'Bills');
const billTotal = money('billTotalSen', 'Bill total');
const refunded = money('refundedSen', 'Refunded');
const net = money('netSen', 'Net sales');
const avgBill = money('avgBillSen', 'Average bill', average('billTotalSen', 'bills'));
const profitCols = [money('netSen', 'Sales before SST'), money('costSen', 'Cost'), money('profitSen', 'Profit')];
const weightKg = num('weightKg', 'Weight (kg)', 'sum');

export const REPORTS: ReportDef[] = [
  {
    id: 'sales_summary', group: 'Sales', title: 'Sales summary',
    about: 'Each day: bills, refunds, voids, net sales, tax, cost and profit. Net sales, SST and profit are the daily report\'s figures.',
    columns: [date, bills, billTotal, avgBill, money('discountSen', 'Discounts'), int('voids', 'Voided bills'), int('refunds', 'Refunds'),
      refunded, net, money('sstSen', 'SST'), money('serviceChargeSen', 'Service charge'), money('roundingSen', 'Rounding'),
      money('revenueSen', 'Sales before SST'), money('costSen', 'Cost'), money('profitSen', 'Profit')],
    compare: ['bills', 'netSen', 'profitSen'],
  },
  {
    id: 'sales_by_item', group: 'Sales', title: 'Sales by item',
    about: 'Quantity and sales before SST of each item, after refunds. Weighed items also show their weight.',
    columns: [text('item', 'Item'), text('variant', 'Variant'), text('category', 'Category'), int('qty', 'Qty'), weightKg,
      money('netSen', 'Sales before SST'), money('sstSen', 'SST')],
    compare: ['qty', 'netSen'],
  },
  {
    id: 'sales_by_category', group: 'Sales', title: 'Sales by category', about: 'Quantity and sales before SST of each category, after refunds.',
    columns: [text('category', 'Category'), int('qty', 'Qty'), money('netSen', 'Sales before SST'), money('sstSen', 'SST')],
    compare: ['qty', 'netSen'],
  },
  {
    id: 'sales_by_hour', group: 'Sales', title: 'Sales by hour', about: 'Which hours of the day sell most, over the whole period.',
    columns: [text('hour', 'Hour'), bills, billTotal, refunded, net], compare: ['bills', 'netSen'],
  },
  {
    id: 'sales_by_daypart', group: 'Sales', title: 'Sales by time of day', about: 'Morning, lunch, afternoon, evening and night.',
    columns: [text('daypart', 'Time of day'), bills, billTotal, refunded, net], compare: ['bills', 'netSen'],
  },
  {
    id: 'sales_by_payment', group: 'Sales', title: 'Sales by payment type',
    about: 'Money taken and given back by each payment type. A voided sale counts as a sale and as a refund.',
    columns: [text('method', 'Payment type'), int('sales', 'Sales'), money('salesSen', 'Taken'), int('refunds', 'Refunds'), refunded, net],
    compare: ['netSen'],
  },
  {
    id: 'sales_by_staff', group: 'Sales', title: 'Sales by staff',
    about: 'Who sold what. A refund is taken off the person who made it; a void off the person who made the sale.',
    columns: [text('staff', 'Staff'), bills, billTotal, avgBill, int('voids', 'Voided bills'), refunded, net], compare: ['bills', 'netSen'],
  },
  {
    id: 'sales_by_order_type', group: 'Sales', title: 'Sales by order type', about: 'Takeaway, dine in and delivery.',
    columns: [text('orderType', 'Order type'), bills, billTotal, avgBill, refunded, net], compare: ['bills', 'netSen'],
  },
  {
    id: 'sales_by_outlet', group: 'Sales', title: 'Sales by outlet', about: 'Each outlet side by side.', multiOutlet: true,
    columns: [text('outlet', 'Outlet'), bills, billTotal, avgBill, refunded, net], compare: ['bills', 'netSen'],
  },
  {
    id: 'discounts', group: 'Money', title: 'Discounts, promotions and vouchers',
    about: 'What was given away on completed sales, and points redeemed by members.',
    columns: [text('type', 'Type'), text('name', 'Name or reason'), int('uses', 'Times used'), money('discountSen', 'Amount')],
    compare: ['uses', 'discountSen'],
  },
  {
    id: 'refunds', group: 'Money', title: 'Refunds and voids', about: 'Every refund and void of a paid sale, newest first.',
    columns: [date, text('time', 'Time'), text('receipt', 'Receipt'), text('type', 'Type'), text('staff', 'Staff'),
      text('approvedBy', 'Approved by'), text('reason', 'Reason'), text('method', 'Paid back by'), money('amountSen', 'Amount')],
  },
  {
    id: 'order_voids', feature: 'tables', group: 'Money', title: 'Voided before payment',
    about: 'Items taken off a table order before it was paid. No money moved, so these are not refunds.',
    columns: [date, text('time', 'Time'), text('table', 'Table'), text('item', 'Item'), text('variant', 'Variant'), int('qty', 'Qty'),
      money('valueSen', 'Value'), text('reason', 'Reason'), text('staff', 'Staff'), text('approvedBy', 'Approved by')],
  },
  {
    id: 'tax', group: 'Money', title: 'SST and service charge', about: 'Per day, after refunds.',
    columns: [date, money('taxedSalesSen', 'Taxed sales'), money('untaxedSalesSen', 'Untaxed sales'), money('serviceChargeSen', 'Service charge'),
      money('sstItemsSen', 'SST on items'), money('sstServiceChargeSen', 'SST on service charge'), money('sstSen', 'Total SST'),
      money('roundingSen', 'Rounding'), net],
    compare: ['sstSen', 'serviceChargeSen'],
  },
  {
    id: 'profit', server: 'sales_by_item', group: 'Money', title: 'Product sales and profit',
    about: 'Each item\'s sales before SST, its cost at the time of sale, and what was left over.',
    columns: [text('item', 'Item'), text('variant', 'Variant'), text('category', 'Category'), int('qty', 'Qty'), ...profitCols,
      pct('marginPct', 'Margin', (t) => (t.netSen! > 0 ? Math.round((t.profitSen! / t.netSen!) * 1000) / 10 : null))],
    compare: ['netSen', 'profitSen'],
  },
  {
    id: 'stock_balance', group: 'Stock', title: 'Stock balance', snapshot: true,
    about: 'What is on hand now at each outlet, valued at today\'s cost. Weighed items are in grams.',
    columns: [text('outlet', 'Outlet'), text('item', 'Item'), text('variant', 'Variant'), text('sku', 'SKU'), text('unit', 'Unit'),
      int('onHand', 'On hand', 'none'), int('reserved', 'Reserved', 'none'), int('available', 'Available', 'none'), text('low', 'Low'),
      money('costSen', 'Value at cost')],
  },
  {
    id: 'stock_movements', group: 'Stock', title: 'Stock movements', about: 'What came in and went out of each item. Weighed items are in grams.',
    columns: [text('item', 'Item'), text('variant', 'Variant'), text('unit', 'Unit'), ...(['received:Received', 'sold:Sold',
      'returned:Returned', 'wasted:Thrown away', 'marked:Marked down', 'adjusted:Adjusted', 'transferred:Transferred',
      'lost:Lost in transfer', 'change:Change'].map((s) => { const [k, l] = s.split(':'); return int(k!, l!, 'none'); }))],
  },
  {
    id: 'wastage', group: 'Stock', title: 'Wastage and losses',
    about: 'Thrown away, lost between outlets, and short at a stock-take. Ingredient wastage is in Ingredient usage.',
    columns: [text('item', 'Item'), text('variant', 'Variant'), text('kind', 'Kind'), text('unit', 'Unit'), int('qty', 'Qty', 'none'), money('costSen', 'Cost')],
    compare: ['costSen'],
  },
  {
    id: 'stocktake_variance', feature: 'stockTakes', group: 'Stock', title: 'Stock-take variance', about: 'Differences found by posted stock-takes.',
    columns: [date, text('take', 'Stock-take'), text('outlet', 'Outlet'), text('item', 'Item'), text('unit', 'Unit'), int('expected', 'Expected', 'none'),
      int('counted', 'Counted', 'none'), int('variance', 'Difference', 'none'), money('valueSen', 'Value'), text('note', 'Note')],
  },
  {
    id: 'transfers', group: 'Stock', title: 'Transfers', multiOutlet: true,
    about: 'Stock moved between outlets. Transfers are never sales; only a shortage is a loss.',
    columns: [date, text('transfer', 'Transfer'), text('from', 'From'), text('to', 'To'), text('status', 'Status'), int('sent', 'Sent', 'none'),
      int('received', 'Received', 'none'), int('short', 'Short', 'none'), money('lossSen', 'Loss')],
  },
  {
    id: 'purchase_orders', feature: 'purchasing', group: 'Purchasing', title: 'Purchase orders', about: 'Orders made in the period and what has arrived on them.',
    columns: [date, text('po', 'Order'), text('supplier', 'Supplier'), text('outlet', 'Outlet'), text('status', 'Status'),
      money('orderedSen', 'Ordered'), money('receivedSen', 'Received', 'none')],
  },
  {
    id: 'receipts', feature: 'purchasing', group: 'Purchasing', title: 'Goods received', about: 'Each delivery in the period.',
    columns: [date, text('po', 'Order / delivery'), text('supplier', 'Supplier'), text('outlet', 'Outlet'), text('receivedBy', 'Received by'),
      text('note', 'Note'), money('receivedSen', 'Value')],
  },
  {
    id: 'supplier_spend', feature: 'purchasing', group: 'Purchasing', title: 'Supplier spend', about: 'The value of what each supplier delivered.',
    columns: [text('supplier', 'Supplier'), int('orders', 'Orders'), int('deliveries', 'Deliveries'), money('receivedSen', 'Value received')],
    compare: ['receivedSen'],
  },
  {
    id: 'member_points_credit', feature: 'members', group: 'Members', title: 'Points and store credit', noOutlet: true, about: 'Per day, for the whole shop.',
    columns: [date, int('earned', 'Points earned'), int('redeemed', 'Points redeemed'), int('expired', 'Points expired'),
      int('pointsAdjusted', 'Points adjusted'), money('topupSen', 'Credit topped up'), money('spentSen', 'Credit spent'),
      money('creditRefundedSen', 'Credit refunded'), money('creditAdjustedSen', 'Credit adjusted')],
    compare: ['earned', 'redeemed', 'topupSen'],
  },
  {
    id: 'new_members', feature: 'members', group: 'Members', title: 'New members', noOutlet: true, about: 'Members who joined each day.',
    columns: [date, int('members', 'New members'), int('consented', 'Agreed to marketing')], compare: ['members'],
  },
  {
    id: 'top_customers', feature: 'members', group: 'Members', title: 'Top customers', about: 'The 100 members who spent most in the period.',
    columns: [text('member', 'Member'), text('phone', 'Phone'), int('visits', 'Visits'), money('spendSen', 'Spent'),
      money('avgSen', 'Average visit', 'none')],
  },
  {
    id: 'deposits', feature: 'reservations', group: 'Money', title: 'Reservation deposits',
    about: 'Money held for bookings: taken, used on bills, refunded and kept each day, and what was still held that evening. Deposits are not sales; kept ones are other income.',
    columns: [date, text('outlet', 'Outlet'), money('takenSen', 'Taken'), money('appliedSen', 'Used on bills'),
      money('refundedSen', 'Refunded'), money('forfeitedSen', 'Kept (other income)'), money('heldSen', 'Held that evening', 'none'),
      int('conflicts', 'Done twice')],
  },
  {
    id: 'tables', feature: 'tables', group: 'Tables and orders', title: 'Table turnover', about: 'Paid table orders: how often, how long, and how much.',
    columns: [text('table', 'Table'), text('outlet', 'Outlet'), int('seats', 'Seats', 'none'), int('orders', 'Orders'),
      num('turnsPerDay', 'Orders per day used'), int('avgMinutes', 'Average minutes', 'none'), money('spendSen', 'Spent'),
      money('avgSen', 'Average order', average('spendSen', 'orders'))],
    compare: ['orders', 'spendSen'],
  },
  {
    id: 'kitchen_times', feature: 'tables', group: 'Tables and orders', title: 'Kitchen ticket times',
    about: 'Minutes from a ticket being sent to being marked done. Late means past the station\'s red time.',
    columns: [text('station', 'Station'), text('outlet', 'Outlet'), int('tickets', 'Tickets'), int('done', 'Marked done'),
      num('avgMinutes', 'Average minutes'), num('maxMinutes', 'Longest'), int('late', 'Late')],
    compare: ['tickets', 'avgMinutes'],
  },
  {
    id: 'qr_orders', feature: 'tables', group: 'Tables and orders', title: 'QR orders', about: 'Orders customers sent from their phones.',
    columns: [date, int('orders', 'Orders'), int('accepted', 'Accepted'), int('rejected', 'Turned down'), int('expired', 'Expired'),
      int('pending', 'Waiting'), money('acceptedSen', 'Accepted value')],
    compare: ['orders', 'acceptedSen'],
  },
];

export interface ReportRange {
  from: string;
  to: string;
}

export interface ReportResult {
  columns: ReportColumn[];
  rows: Row[];
  totals: Record<string, number | null>;
  /** Set when only the first rows are shown: how many there are in all. The totals cover all of them. */
  truncated: { shown: number; count: number } | null;
}

interface Raw {
  rows: Row[];
  totals?: Record<string, number>;
  truncated?: boolean;
  count?: number;
}

const dayCount = (r: ReportRange): number => Math.round((Date.parse(r.to) - Date.parse(r.from)) / 86_400_000) + 1;

/** The same number of days, ending the day before the range starts. */
export function previousRange(r: ReportRange): ReportRange {
  const n = dayCount(r);
  return { from: addDays(r.from, -n), to: addDays(r.from, -1) };
}

export function checkRange(r: ReportRange): void {
  if (mytDayStart(r.from) === null || mytDayStart(r.to) === null) throw new ValidationError('Choose both dates');
  if (r.to < r.from) throw new ValidationError('The end date is before the start date');
  if (dayCount(r) > MAX_DAYS) throw new ValidationError(`A report covers at most ${MAX_DAYS} days`);
}

const numberOf = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);
const isSummed = (c: ReportColumn): boolean => c.total === 'sum' || (c.total === undefined && (c.type === 'int' || c.type === 'money'));

function totalsOf(columns: ReportColumn[], raw: Raw): Record<string, number | null> {
  const sums: Record<string, number> = {};
  for (const c of columns) {
    if (!isSummed(c)) continue;
    // A capped list sums only what the server summed over every row.
    if (raw.truncated) {
      if (raw.totals?.[c.key] !== undefined) sums[c.key] = raw.totals[c.key]!;
    } else sums[c.key] = Math.round(raw.rows.reduce((a, r) => a + numberOf(r[c.key]), 0) * 1000) / 1000;
  }
  const out: Record<string, number | null> = { ...sums };
  if (!raw.truncated) for (const c of columns) if (typeof c.total === 'function') out[c.key] = c.total(sums);
  return out;
}

const changePct = (now: unknown, before: unknown): number | null => {
  const b = numberOf(before);
  return b === 0 ? null : Math.round(((numberOf(now) - b) / Math.abs(b)) * 1000) / 10;
};

/** Adds a "before" and a "change" column after each compared column. */
function withComparison(def: ReportDef, now: Raw, before: Raw, shift: number): ReportResult {
  const keyOf = (r: Row): string => String(r.date ?? r.key);
  const shifted = before.rows.map((r) => (typeof r.date === 'string' ? { ...r, date: addDays(r.date, shift) } : r));
  const prior = new Map(shifted.map((r) => [keyOf(r), r]));
  const identity = def.columns.filter((c) => c.type === 'text' || c.type === 'date').map((c) => c.key);
  const rows: Row[] = [...now.rows];
  const have = new Set(rows.map(keyOf));
  // What sold before but not now still has a row, so the "before" column adds up.
  for (const r of shifted) {
    if (have.has(keyOf(r))) continue;
    const blank: Row = { key: r.key };
    for (const k of identity) blank[k] = r[k];
    for (const c of def.columns) if (isSummed(c)) blank[c.key] = 0;
    rows.push(blank);
  }
  if (rows.length > now.rows.length && def.columns[0]!.type === 'date') rows.sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
  const compared = new Set(def.compare);
  const columns: ReportColumn[] = def.columns.flatMap((c) =>
    compared.has(c.key)
      ? [c, { key: `${c.key}__prev`, label: `${c.label} before`, type: c.type, total: 'none' as const },
          { key: `${c.key}__change`, label: `${c.label} change`, type: 'pct' as const, total: 'none' as const }]
      : [c],
  );
  const merged = rows.map((r) => {
    const out: Row = { ...r };
    const b = prior.get(keyOf(r));
    for (const k of compared) {
      out[`${k}__prev`] = b ? (b[k] ?? null) : 0;
      out[`${k}__change`] = changePct(r[k], b?.[k]);
    }
    return out;
  });
  const totals = totalsOf(def.columns, { rows });
  const beforeTotals = totalsOf(def.columns, before);
  for (const k of compared) {
    totals[`${k}__prev`] = beforeTotals[k] ?? null;
    totals[`${k}__change`] = totals[k] === undefined || totals[k] === null ? null : changePct(totals[k], beforeTotals[k]);
  }
  return { columns, rows: merged, totals, truncated: null };
}

export async function loadReport(
  deps: BoDeps,
  def: ReportDef,
  range: ReportRange,
  opts: { outletId?: string | null; compare?: boolean } = {},
): Promise<ReportResult> {
  checkRange(range);
  const run = async (r: ReportRange): Promise<Raw> => {
    const x = await deps.gw.rpc<Raw | null>('bo_report', {
      p_report: def.server ?? def.id,
      p_from: r.from,
      p_to: r.to,
      p_outlet: def.noOutlet ? null : (opts.outletId ?? null),
    });
    return { ...x, rows: x?.rows ?? [] };
  };
  const now = await run(range);
  if (opts.compare && def.compare) return withComparison(def, now, await run(previousRange(range)), dayCount(range));
  return {
    columns: def.columns,
    rows: now.rows,
    totals: totalsOf(def.columns, now),
    truncated: now.truncated ? { shown: now.rows.length, count: now.count ?? now.rows.length } : null,
  };
}

export const truncatedNote = (t: { shown: number; count: number }): string =>
  `Showing the first ${t.shown} of ${t.count} rows. The totals cover all of them. Choose a shorter period to see the rest.`;

// ---------------------------------------------------------------- files

/** A cell for a file: sen as RM, everything else as it is. */
const fileValue = (c: ReportColumn, v: unknown): unknown => (v === null || v === undefined ? '' : c.type === 'money' ? numberOf(v) / 100 : v);

/** File headers say what a money or percentage column is in. Date columns keep the key "date" so toCsv writes dd/mm/yyyy. */
function csvColumns(columns: ReportColumn[]): CsvColumn[] {
  return columns.map((c) => ({
    key: c.key,
    header: c.type === 'money' ? `${c.label} (RM)` : c.type === 'pct' ? `${c.label} (%)` : c.label,
    ...(c.type === 'money' ? { money: true } : {}),
  }));
}

const fileRow = (columns: ReportColumn[], r: Row): Row => Object.fromEntries(columns.map((c) => [c.key, fileValue(c, r[c.key])]));

/** The totals as a last row labelled "Total" in the first column (which is never a number). */
function totalRow(result: ReportResult): Row | null {
  if (result.rows.length === 0 || !result.columns.some((c) => result.totals[c.key] !== undefined && result.totals[c.key] !== null)) return null;
  const row = Object.fromEntries(result.columns.map((c) => [c.key, fileValue(c, result.totals[c.key])]));
  row[result.columns[0]!.key] = 'Total';
  return row;
}

export function reportCsv(result: ReportResult): string {
  const rows = result.rows.map((r) => fileRow(result.columns, r));
  const total = totalRow(result);
  if (total) rows.push(total);
  if (result.truncated) rows.push({ [result.columns[0]!.key]: truncatedNote(result.truncated) });
  // toCsv formats the "date" column; the total and note rows are not dates and pass through unchanged.
  return toCsv(rows, csvColumns(result.columns));
}

export async function reportWorkbook(result: ReportResult, about: { title: string; period: string; outlet: string }): Promise<Uint8Array> {
  const ExcelJS = await loadExcelJs();
  const wb = new ExcelJS.Workbook();
  wb.created = new Date(0);
  const ws = wb.addWorksheet(about.title.replace(/[[\]:*?/\\]/g, ' ').slice(0, 31));
  ws.columns = csvColumns(result.columns).map((c) => ({
    header: neutraliseFormula(c.header),
    key: c.key,
    width: Math.max(12, c.header.length + 2),
    style: c.money ? { numFmt: '0.00' } : {},
  }));
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  const add = (r: Row) => {
    const shown = typeof r.date === 'string' ? { ...r, date: formatDateDMY(r.date) } : r;
    return ws.addRow(Object.fromEntries(Object.entries(shown).map(([k, v]) => [k, safeCell(v)])));
  };
  for (const r of result.rows) add(fileRow(result.columns, r));
  const total = totalRow(result);
  if (total) add(total).font = { bold: true };
  const info = wb.addWorksheet('About');
  info.addRows([
    ['Report', safeCell(about.title)],
    ['Period', safeCell(about.period)],
    ['Outlet', safeCell(about.outlet)],
    ...(result.truncated ? [['Note', safeCell(truncatedNote(result.truncated))]] : []),
  ]);
  const buf = await wb.xlsx.writeBuffer();
  return new Uint8Array(buf as ArrayBuffer);
}
