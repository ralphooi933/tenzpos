import { plainText } from '../../domain/einvoice';
import { formatDateDMY, mytDayBoundsUtc, toMyt } from '../../domain';
import { ValidationError } from '../../counter/services/errors';
import { selectAll, type Row } from '../data/gateway';
import type { BoDeps } from '../deps';
import { mytDayStart } from '../format';
import { loadPaymentTypes, paymentNamer } from './paymentTypes';
import { loadOutlets } from './outlets';
import { addDays } from './dashboardPeriod';

/** MYT calendar days, `YYYY-MM-DD`, both inclusive. */
export interface ExportRange {
  from: string;
  to: string;
}

export interface ExportData {
  sales: Row[];
  lines: Row[];
  payments: Row[];
  refunds: Row[];
  summary: Row[];
  /** The summary sheet's columns: the fixed ones plus a sales and a refunds column for each payment type. Absent = the default four. */
  summaryColumns?: CsvColumn[];
  /** The sales sheet's columns when the shop has more than one outlet (an Outlet column is added). Absent = SALES_COLUMNS. */
  salesColumns?: CsvColumn[];
}

export interface CsvColumn {
  key: string;
  header: string;
  /** The cell holds RM as a number; it is written with two decimals. */
  money?: boolean;
}

const money = (key: string, header: string): CsvColumn => ({ key, header, money: true });

export const SALES_COLUMNS: CsvColumn[] = [
  { key: 'date', header: 'Date' },
  { key: 'time', header: 'Time' },
  { key: 'receipt', header: 'Receipt' },
  { key: 'source', header: 'Source' },
  { key: 'method', header: 'Method' },
  money('subtotal', 'Subtotal (RM)'),
  money('promotion', 'Promotion discount (RM)'),
  money('voucher', 'Voucher discount (RM)'),
  money('manual', 'Manual discount (RM)'),
  { key: 'manual_reasons', header: 'Manual discount reasons' },
  money('sst', 'SST (RM)'),
  money('service_charge', 'Service charge (RM)'),
  money('total_before_rounding', 'Total before rounding (RM)'),
  money('rounding', 'Rounding (RM)'),
  money('total', 'Total (RM)'),
  { key: 'status', header: 'Status' },
  { key: 'voucher_code', header: 'Voucher code' },
  { key: 'payment_ref', header: 'Payment reference' },
];

/** SALES_COLUMNS with an Outlet column after the receipt number (only a shop with more than one outlet has it). */
export function salesColumnsWithOutlet(): CsvColumn[] {
  const i = SALES_COLUMNS.findIndex((c) => c.key === 'receipt');
  return [...SALES_COLUMNS.slice(0, i + 1), { key: 'outlet', header: 'Outlet' }, ...SALES_COLUMNS.slice(i + 1)];
}

export const LINES_COLUMNS: CsvColumn[] = [
  { key: 'date', header: 'Date' },
  { key: 'receipt', header: 'Receipt' },
  { key: 'item', header: 'Item' },
  { key: 'variant', header: 'Variant' },
  { key: 'addons', header: 'Add-ons' },
  { key: 'qty', header: 'Qty' },
  money('unit_price', 'Unit price (RM)'),
  money('unit_cost', 'Unit cost (RM)'),
  money('gross', 'Gross (RM)'),
  money('promotion', 'Promotion discount (RM)'),
  money('discounts', 'Manual and cart discounts (RM)'),
  money('net', 'Net (RM)'),
  { key: 'sst_rate', header: 'SST rate (%)' },
  money('sst_amount', 'SST (RM)'),
  { key: 'weight_g', header: 'Weight (g)' },
];

export const PAYMENTS_COLUMNS: CsvColumn[] = [
  { key: 'date', header: 'Date' },
  { key: 'time', header: 'Time' },
  { key: 'type', header: 'Type' },
  { key: 'receipt', header: 'Receipt' },
  { key: 'method', header: 'Method' },
  money('amount', 'Amount (RM)'),
];

export const REFUNDS_COLUMNS: CsvColumn[] = [
  { key: 'date', header: 'Date' },
  { key: 'time', header: 'Time' },
  { key: 'receipt', header: 'Receipt of original sale' },
  { key: 'item', header: 'Item' },
  { key: 'variant', header: 'Variant' },
  { key: 'qty', header: 'Qty' },
  { key: 'reason', header: 'Reason' },
  { key: 'method', header: 'Method' },
  money('net', 'Net (RM)'),
  money('sst', 'SST (RM)'),
  { key: 'restock', header: 'Returned to stock' },
];

export const SUMMARY_COLUMNS: CsvColumn[] = [
  { key: 'date', header: 'Date' },
  { key: 'sales_count', header: 'Sales' },
  money('sales', 'Sales total (RM)'),
  { key: 'refunds_count', header: 'Refunds' },
  money('refunds', 'Refunds total (RM)'),
  money('net', 'Net (RM)'),
  money('revenue', 'Revenue before SST (RM)'),
  money('cost', 'Cost (RM)'),
  money('profit', 'Profit (RM)'),
  money('sst', 'SST (RM)'),
  money('service_charge', 'Service charge (RM)'),
  money('rounding', 'Rounding (RM)'),
  money('promotion', 'Promotion discount (RM)'),
  money('voucher', 'Voucher discount (RM)'),
  money('manual', 'Manual discount (RM)'),
  money('cash_sales', 'Cash sales (RM)'),
  money('cash_refunds', 'Cash refunds (RM)'),
  money('duitnow_sales', 'DuitNow sales (RM)'),
  money('duitnow_refunds', 'DuitNow refunds (RM)'),
  money('tng_sales', 'E-wallet sales (RM)'),
  money('tng_refunds', 'E-wallet refunds (RM)'),
  money('card_sales', 'Card sales (RM)'),
  money('card_refunds', 'Card refunds (RM)'),
  money('credit_sales', 'Store credit sales (RM)'),
  money('credit_refunds', 'Store credit refunds (RM)'),
];

/** The summary columns for a shop's payment types (by id, headed by the type's name). */
export function summaryColumnsFor(types: ReadonlyArray<{ id: string; name: string }>): CsvColumn[] {
  const fixed = SUMMARY_COLUMNS.filter((c) => !/^(cash|duitnow|tng|card|credit)_(sales|refunds)$/.test(c.key));
  return [
    ...fixed,
    ...types.flatMap((t) => [money(`${t.id}_sales`, `${t.name} sales (RM)`), money(`${t.id}_refunds`, `${t.name} refunds (RM)`)]),
  ];
}

const CHUNK = 100;
const SUMMARY_SPAN_DAYS = 366; // bo_sales_summary refuses a longer range

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
/** Sen to RM, for display only. */
const rm = (sen: unknown): number => num(sen) / 100;
const pad = (n: number): string => String(n).padStart(2, '0');

function mytParts(iso: unknown): { date: string; time: string } {
  const ms = Date.parse(text(iso));
  if (Number.isNaN(ms)) return { date: '', time: '' };
  const { dateISO, minutes } = toMyt(new Date(ms));
  return { date: dateISO, time: `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}` };
}

function validateRange(r: ExportRange): void {
  if (mytDayStart(r.from) === null) throw new ValidationError('From date is not a real date');
  if (mytDayStart(r.to) === null) throw new ValidationError('To date is not a real date');
  if (r.to < r.from) throw new ValidationError('The to date is before the from date');
}

function* chunks<T>(list: T[]): Generator<T[]> {
  for (let i = 0; i < list.length; i += CHUNK) yield list.slice(i, i + CHUNK);
}

async function selectByIds(deps: BoDeps, table: string, col: string, ids: string[], order: string[]): Promise<Row[]> {
  const out: Row[] = [];
  for (const part of chunks(ids)) {
    out.push(
      ...(await selectAll(deps.gw, table, {
        filters: [{ col, op: 'in', value: part }],
        order: order.map((c) => ({ col: c })),
      })),
    );
  }
  return out;
}

const byWhen = (a: Row, b: Row): number =>
  text(a.date).localeCompare(text(b.date)) || text(a.time).localeCompare(text(b.time));

/** One row of the sales sheet. `outletName` is given when the shop has more than one outlet. */
function saleSheetRow(s: Row, nameOf: (id: string) => string, outletName: ((id: string) => string) | null): Row {
  const when = mytParts(s.created_at);
  const reasons = Array.isArray(s.manual_discount_reasons) ? (s.manual_discount_reasons as unknown[]).map(text).join('; ') : '';
  return {
    ...when,
    receipt: text(s.receipt_no),
    ...(outletName ? { outlet: outletName(text(s.outlet_id)) } : {}),
    source: text(s.source),
    method: nameOf(text(s.payment_method)),
    subtotal: rm(s.subtotal_sen),
    promotion: rm(s.promotion_discount_sen),
    voucher: rm(s.voucher_discount_sen),
    manual: rm(s.manual_discount_sen),
    manual_reasons: reasons,
    sst: rm(s.sst_sen),
    service_charge: rm(s.service_charge_sen),
    total_before_rounding: rm(s.total_before_rounding_sen),
    rounding: rm(s.rounding_adjustment_sen),
    total: rm(s.total_sen),
    status: text(s.status),
    voucher_code: typeof s.voucher_code === 'string' ? s.voucher_code : '',
    payment_ref: typeof s.payment_ref === 'string' ? s.payment_ref : '',
  };
}

function lineSheetRow(l: Row, sale: Row): Row {
  return {
    date: mytParts(sale.created_at).date,
    receipt: text(sale.receipt_no),
    item: text(l.item_name),
    variant: text(l.variant_name),
    addons: Array.isArray(l.addons) ? (l.addons as Array<Record<string, unknown>>).map((a) => text(a?.name)).join('; ') : '',
    qty: num(l.qty),
    unit_price: rm(l.unit_price_sen),
    unit_cost: rm(l.unit_cost_sen),
    gross: rm(l.gross_sen),
    promotion: rm(l.promotion_discount_sen),
    discounts: rm(num(l.manual_discount_sen) + num(l.cart_discount_sen)),
    net: rm(l.net_sen),
    sst_rate: num(l.sst_rate_bp) / 100,
    sst_amount: rm(l.sst_sen),
    weight_g: l.weight_g === null || l.weight_g === undefined ? '' : num(l.weight_g),
  };
}

/** The summary sheet's rows: the server's own daily totals, asked for a year at a time. */
async function loadSummaryRows(deps: BoDeps, r: ExportRange, outletId: string | null, types: ReadonlyArray<{ id: string }>): Promise<Row[]> {
  const summary: Row[] = [];
  for (let from = r.from; from <= r.to; from = addDays(from, SUMMARY_SPAN_DAYS + 1)) {
    const to = addDays(from, SUMMARY_SPAN_DAYS) < r.to ? addDays(from, SUMMARY_SPAN_DAYS) : r.to;
    const days = await deps.gw.rpc<Array<Record<string, unknown>> | null>('bo_sales_summary', {
      p_from: from,
      p_to: to,
      ...(outletId ? { p_outlet: outletId } : {}),
    });
    for (const d of days ?? []) {
      const by = (d.byMethod ?? {}) as Record<string, { salesSen?: unknown; refundsSen?: unknown } | undefined>;
      const row: Row = {
        date: text(d.date),
        sales_count: num(d.salesCount),
        sales: rm(d.salesSen),
        refunds_count: num(d.refundsCount),
        refunds: rm(d.refundsSen),
        net: rm(d.netSen),
        revenue: rm(d.revenueSen),
        cost: rm(d.costSen),
        profit: rm(d.profitSen),
        sst: rm(d.sstSen),
        service_charge: rm(d.serviceChargeSen),
        rounding: rm(d.roundingSen),
        promotion: rm(d.promotionDiscountSen),
        voucher: rm(d.voucherDiscountSen),
        manual: rm(d.manualDiscountSen),
      };
      const ids = [...new Set([...types.map((t) => t.id), 'credit', ...Object.keys(by)])];
      for (const m of ids) {
        row[`${m}_sales`] = rm(by[m]?.salesSen);
        row[`${m}_refunds`] = rm(by[m]?.refundsSen);
      }
      summary.push(row);
    }
  }
  return summary;
}

/**
 * Everything the accountant export holds for the MYT days `r.from` to `r.to`. Sales are chosen by their own
 * `created_at`, refunds by theirs (a refund counts on the day it happens), both as the half-open UTC range of
 * those days. Every list is read in pages of 1000.
 */
export async function loadExportData(deps: BoDeps, r: ExportRange, o: { outletId?: string | null } = {}): Promise<ExportData> {
  validateRange(r);
  const outletId = o.outletId ?? null;
  const startUtc = mytDayBoundsUtc(r.from).startUtc;
  const endUtc = mytDayBoundsUtc(r.to).endUtc;
  const inRange = [
    { col: 'created_at', op: 'gte' as const, value: startUtc },
    { col: 'created_at', op: 'lt' as const, value: endUtc },
    ...(outletId ? [{ col: 'outlet_id', op: 'eq' as const, value: outletId }] : []),
  ];
  const inOrder = [{ col: 'created_at' }, { col: 'id' }];

  const [outlets, types, saleRows, refundRows] = await Promise.all([
    loadOutlets(deps).catch(() => null),
    loadPaymentTypes(deps),
    selectAll(deps.gw, 'sales', { filters: inRange, order: inOrder }),
    selectAll(deps.gw, 'refunds', { filters: inRange, order: inOrder }),
  ]);
  const showOutlets = outlets?.multi === true;
  const nameOf = paymentNamer(types);

  // Original sales of the refunds that are not themselves in the range, for their receipt numbers and line names.
  const saleById = new Map(saleRows.map((s) => [text(s.id), s]));
  const missing = [...new Set(refundRows.map((x) => text(x.sale_id)))].filter((id) => !saleById.has(id));
  for (const s of await selectByIds(deps, 'sales', 'id', missing, ['id'])) saleById.set(text(s.id), s);

  const lineSaleIds = [...saleById.keys()].sort();
  const [lineRows, refundLineRows] = await Promise.all([
    selectByIds(deps, 'sale_lines', 'sale_id', lineSaleIds, ['sale_id', 'line_index', 'id']),
    selectByIds(deps, 'refund_lines', 'refund_id', refundRows.map((x) => text(x.id)), ['refund_id', 'sale_line_id']),
  ]);
  const lineById = new Map(lineRows.map((l) => [text(l.id), l]));

  const receiptOf = (saleId: unknown): string => text(saleById.get(text(saleId))?.receipt_no);

  const sales = saleRows.map((s) => saleSheetRow(s, nameOf, showOutlets ? outlets.nameOf : null));

  const rangeSaleIds = new Set(saleRows.map((s) => text(s.id)));
  const lines = lineRows
    .filter((l) => rangeSaleIds.has(text(l.sale_id)))
    .map((l) => lineSheetRow(l, saleById.get(text(l.sale_id))!));

  const refundById = new Map(refundRows.map((x) => [text(x.id), x]));
  const refunds: Row[] = refundLineRows.map((rl) => {
    const refund = refundById.get(text(rl.refund_id))!;
    const line = lineById.get(text(rl.sale_line_id));
    return {
      ...mytParts(refund.created_at),
      receipt: receiptOf(refund.sale_id),
      item: text(line?.item_name),
      variant: text(line?.variant_name),
      qty: num(rl.qty),
      reason: text(refund.reason),
      method: nameOf(text(refund.method)),
      net: rm(rl.net_sen),
      sst: rm(rl.sst_sen),
      restock: rl.restock === true ? 'yes' : 'no',
    };
  });
  refunds.sort(byWhen);

  // Deposit money moved on its own: when it was taken and when it was given back. Named apart from the sale
  // payments, so the plain method names still add up to the Summary sheet.
  const deposits =
    (await deps.gw.rpc<Array<{ kind: string; sen: number; method: string; receiptNo: string; at: string }> | null>('bo_export_deposits', {
      p_from: startUtc,
      p_to: endUtc,
      ...(outletId ? { p_outlet: outletId } : {}),
    })) ?? [];

  const payments: Row[] = [
    ...saleRows.flatMap((s) => {
      const when = mytParts(s.created_at);
      const used = num(s.deposit_sen);
      const paid = { ...when, type: 'sale', receipt: text(s.receipt_no), method: nameOf(text(s.payment_method)), amount: rm(num(s.total_sen) - used) };
      if (used === 0) return [paid];
      const fromDeposit = { ...when, type: 'sale', receipt: text(s.receipt_no), method: 'Deposit', amount: rm(used) };
      return used === num(s.total_sen) ? [fromDeposit] : [paid, fromDeposit];
    }),
    ...deposits.map((d) => ({
      ...mytParts(d.at),
      type: d.kind === 'taken' ? 'deposit taken' : 'deposit refunded',
      receipt: d.receiptNo,
      method: `${nameOf(d.method)} (deposit)`,
      amount: d.kind === 'taken' ? rm(d.sen) : -rm(d.sen),
    })),
    ...refundRows.map((x) => ({
      ...mytParts(x.created_at),
      type: 'refund',
      receipt: receiptOf(x.sale_id),
      method: nameOf(text(x.method)),
      amount: -rm(x.total_sen),
    })),
  ].sort(byWhen);

  const summary = await loadSummaryRows(deps, r, outletId, types);

  const usedIds = new Set(summary.flatMap((d) => Object.keys(d).filter((k) => k.endsWith('_sales')).map((k) => k.slice(0, -6))));
  const columnTypes = [...types, ...[...usedIds].filter((id) => !types.some((t) => t.id === id)).map((id) => ({ id, name: nameOf(id) }))];
  return {
    sales, lines, payments, refunds, summary,
    summaryColumns: summaryColumnsFor(columnTypes),
    ...(showOutlets ? { salesColumns: salesColumnsWithOutlet() } : {}),
  };
}

const FORMULA_START = /^[=+\-@\t\r]/;

/** Text a spreadsheet would run as a formula gets a leading apostrophe (CSV and Excel injection). Applied to every string cell and header. */
export function neutraliseFormula(s: string): string {
  return FORMULA_START.test(s) ? `'${s}` : s;
}

/** A value for a workbook cell: strings are neutralised, everything else is kept. */
export function safeCell<T>(v: T): T | string {
  return typeof v === 'string' ? neutraliseFormula(plainText(v)) : v;
}

function csvCell(value: unknown, col: CsvColumn): string {
  if (value === null || value === undefined) return '';
  let s: string;
  if (typeof value === 'number') s = col.money ? value.toFixed(2) : String(value);
  else {
    s = col.key === 'date' ? formatDateDMY(String(value)) : String(value);
    s = neutraliseFormula(s);
  }
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** RFC 4180: CRLF row ends, quotes doubled, a UTF-8 byte order mark first so Excel reads it as UTF-8. */
export function toCsv(rows: Row[], columns: CsvColumn[]): string {
  const head = columns.map((c) => csvCell(c.header, { key: c.key, header: c.header })).join(',');
  const body = rows.map((row) => columns.map((c) => csvCell(row[c.key], c)).join(',') + '\r\n').join('');
  return `﻿${head}\r\n${body}`;
}

const SHEETS: Array<{ name: string; key: Exclude<keyof ExportData, 'summaryColumns' | 'salesColumns'>; columns: CsvColumn[] }> = [
  { name: 'Sales', key: 'sales', columns: SALES_COLUMNS },
  { name: 'Lines', key: 'lines', columns: LINES_COLUMNS },
  { name: 'Payments', key: 'payments', columns: PAYMENTS_COLUMNS },
  { name: 'Refunds', key: 'refunds', columns: REFUNDS_COLUMNS },
  { name: 'Summary', key: 'summary', columns: SUMMARY_COLUMNS },
];

/** exceljs, loaded on demand so it stays out of the main bundle (the import is in its own chunk). */
export async function loadExcelJs(): Promise<typeof import('exceljs')> {
  const mod = await import('exceljs');
  return ((mod as unknown as { default?: typeof mod }).default ?? mod) as typeof mod;
}

/** The five-sheet workbook. */
export async function buildWorkbook(data: ExportData): Promise<Uint8Array> {
  const ExcelJS = await loadExcelJs();
  const wb = new ExcelJS.Workbook();
  wb.created = new Date(0);
  for (const sheet of SHEETS) {
    const ws = wb.addWorksheet(sheet.name);
    const columns =
      sheet.key === 'summary' && data.summaryColumns ? data.summaryColumns : sheet.key === 'sales' && data.salesColumns ? data.salesColumns : sheet.columns;
    ws.columns = columns.map((c) => ({
      header: neutraliseFormula(c.header),
      key: c.key,
      width: Math.max(12, c.header.length + 2),
      style: c.money ? { numFmt: '0.00' } : {},
    }));
    ws.getRow(1).font = { bold: true };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    for (const row of data[sheet.key]) {
      const shown = typeof row.date === 'string' ? { ...row, date: formatDateDMY(row.date) } : row;
      ws.addRow(Object.fromEntries(Object.entries(shown).map(([k, v]) => [k, safeCell(v)])));
    }
  }
  const buf = await wb.xlsx.writeBuffer();
  return new Uint8Array(buf as ArrayBuffer);
}

export function exportFileName(r: ExportRange, kind: 'xlsx' | 'sales-csv' | 'lines-csv'): string {
  const span = `${r.from}_to_${r.to}`;
  if (kind === 'xlsx') return `tenzpos-sales_${span}.xlsx`;
  return `${kind === 'sales-csv' ? 'tenzpos-sales' : 'tenzpos-lines'}_${span}.csv`;
}

// The Excel exports made in this browser session, in memory only. History deletion asks
// whether the days it removes were exported first.
let exported: Array<ExportRange & { shopId: string | null }> = [];

export function noteExcelExport(r: ExportRange, shopId: string | null = null): void {
  exported.push({ from: r.from, to: r.to, shopId });
}

/** The ranges exported for this shop: one shop's export says nothing about another's history. */
export function exportedRangesThisSession(shopId: string | null = null): ExportRange[] {
  return exported.filter((r) => r.shopId === shopId).map(({ from, to }) => ({ from, to }));
}

export function resetExportSession(): void {
  exported = [];
}
